/**
 * cartridges: the five modes (quick, research, design, math, coding) and the packs of language and domain notes.
 *  - Loads ~/.local/share/cartridges/<mode>/{cartridge.json, PROMPT.md} (kind "mode") and
 *    ~/.local/share/cartridges/{packs/<pack>,desktop}/{cartridge.json, PROMPT.md} (kind "pack").
 *  - Each user prompt gets a mode: a pinned one (/mode, or COS_MODE in the environment for the whole session), a
 *    one-shot command (/quick, /research, /design, /math, /code), or the mode whose trigger regexes match best (a
 *    matching pack counts half towards its own mode). The one-shot commands start their prompt after the command
 *    returns, so a print or json run (cos -p, cos --mode json) ends without it: those runs pin with COS_MODE. Every
 *    mode but quick stays for follow-ups that match nothing else. Packs load in any mode: each whose triggers match
 *    twice, or once when the prompt is in the pack's own mode, at most two. A prompt typed or dictated while COS answers
 *    joins the running run: it is routed when it starts (message_start), the notes it needs are put before it in
 *    every request (the context hook), and the prompt before it is finished then
 *    (notebook, casebook), so each prompt has its own mode, notes, gates and keepsakes.
 *  - The mode sets each request's sampling, output limit and thinking budget (first step, after a tool result, after
 *    a failed tool), and the search cap that loop-guard reads. Every tool is available in every mode, and the system
 *    prompt never changes: a mode's or pack's PROMPT.md is sent once per session as a hidden note (again after
 *    compaction), and a mode change after that as a one-line note. Options › Interface › Mode notes off (or
 *    CART_DOCTRINE=0) sends no notes. Options › Assistant & modes › Mode pins a mode for every prompt (/mode X pins
 *    one for this conversation), and Mode tuning changes a mode's temperature, thinking, reply length and searches.
 *  - Lookup strictness (Options › Lookup & sources › Strictness: off, low, medium, absolute): its note
 *    (cartridges/checking/LEVEL.md, "[Checking: ...]") holds the rule on checking facts that AGENTS.md points to. It is
 *    sent with the first prompt, again after compaction and when the level changes, with mode notes off too. Low caps
 *    searches at LOW_SEARCH_CAP; Absolute doubles the cap and thinks first (strictMode).
 *  - Model picker: /model lists qwen3.5-4b (core), -fast, -abl, -uabl and the tuned ones cos-train deployed
 *    (deployed.json); picking one switches qwen-server. COS_KEEP_PROFILE=1 never switches (cos-train's evaluation).
 *  - Gates before a run settles (max 2 forced continuations): unverified files, hardware addresses in the
 *    answer that no tool returned.
 *  - Folds old tool output in large chunks when the context is filling up (keeps the cached prefix stable).
 *  - Agent turns to the local server ask for the model's full output limit: Pi's own limit subtracts an estimate
 *    of the prompt that runs high and cut replies to a few tokens near a full window; llama-server stops at its
 *    real context size instead, and Pi's length recovery handles a window that is really full.
 *  - Requests to a tuned (LoRA) profile send cache_prompt: false, including summaries: llama.cpp can reuse a
 *    mismatched cached prefix with a LoRA adapter and repeat an earlier answer.
 *  - Saves verified solutions to the pack's (or mode's) casebook indexed by kb (Options › Memory & keepsakes ›
 *    Casebooks; off when CART_NO_CASEBOOK=1).
 *  - Keeps findings: an answer that cites a link after a lookup or a web search becomes a note in the books folder's
 *    "COS notebook" (notebookNote), indexed by books-index, so a later question finds it in kb without searching
 *    again (Options › Memory & keepsakes › Notebook; off when COS_NO_NOTEBOOK=1, and when CART_NO_CASEBOOK=1,
 *    which evaluations set to keep nothing).
 *  - Logs one line per model request to ~/.local/state/cos/requests.jsonl (mode, purpose, a hash of the tools and
 *    system message) for cartridges/bench/cache_report.py; Options › Memory & keepsakes › Request log (or
 *    COS_REQUEST_LOG=0) turns it off.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import type { Page, Row } from "./options/menu.ts";
import { OPEN_EVENT, PAGE_EVENT } from "./options/panel.ts";
import { get, SETTING_EVENT } from "./options/settings.ts";

const DATA = join(homedir(), ".local/share/cartridges");            // casebooks are always written here
const ROOT = process.env.CART_ROOT || DATA;                         // cartridge definitions (snapshot in evals)
const VERIFIABLE = new Set([".c", ".s", ".asm", ".py", ".cir", ".sp", ".net"]);
const MAX_GATES = 2;
// /temperature: one sampling temperature for every topic, kept in ~/.config/cos/sampling.json ("default" removes it)
const SAMPLING_FILE = process.env.COS_SAMPLING_FILE || join(homedir(), ".config", "cos", "sampling.json");
const TEMPERATURE_RANGE: [number, number] = [0, 2];
const TEMPERATURE_PRESETS: [string, string][] = [
  ["0.2", "focused: steady, repeatable answers"], ["0.6", "balanced"],
  ["1.0", "creative: more varied wording"], ["default", "back to each mode's own setting"],
];

const temperatureCache = new Map<string, { mtimeMs: number; size: number; value: number | undefined }>();

/** the temperature the person chose, or undefined for each mode's own. Cached per file stat (the hot path asks once
 *  per model request); a changed file is re-read. */
export function chosenTemperature(file = SAMPLING_FILE): number | undefined {
  let mtimeMs: number, size: number;
  try {
    const st = statSync(file);
    mtimeMs = st.mtimeMs; size = st.size;
  } catch { return undefined; }
  const hit = temperatureCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.value;
  let value: number | undefined;
  try {
    const t = JSON.parse(readFileSync(file, "utf8")).temperature;
    if (typeof t === "number" && t >= TEMPERATURE_RANGE[0] && t <= TEMPERATURE_RANGE[1]) value = t;
  } catch { /* missing or broken file: mode default */ }
  temperatureCache.set(file, { mtimeMs, size, value });
  return value;
}

/**
 * Save the temperature for every mode (sampling.json), or none (each mode's own).
 * @param t the temperature, or undefined
 * @param file the sampling file
 */
export function saveTemperature(t: number | undefined, file = SAMPLING_FILE): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, (t === undefined ? "{}" : JSON.stringify({ temperature: t })) + "\n");
}

/** The Temperature page's id in Options (the assistant.temperature setting opens it) and its words. */
export const TEMPERATURE_PAGE = "assistant.temperature";
const TEMPERATURE_WORDS = {
  title: "Temperature", own: "Each mode's own", ownHelp: "quick 0.3, research, math and coding 0.6, design 1.0",
  chosen: "chosen", other: "Another value…", otherHelp: `Any value from ${TEMPERATURE_RANGE[0]} to ${TEMPERATURE_RANGE[1]}.`,
  prompt: `Temperature for every mode (${TEMPERATURE_RANGE[0]} to ${TEMPERATURE_RANGE[1]})`,
  bad: `A temperature is a number from ${TEMPERATURE_RANGE[0]} to ${TEMPERATURE_RANGE[1]}.`,
  applies: "applies from the next prompt; Mode tuning's temperature for a mode wins over this",
};

/**
 * The Temperature page: the presets, each mode's own, and any other value.
 * @param ctx the context Options was opened in (for its input dialog)
 * @param file the sampling file
 * @returns the page
 */
export function temperaturePage(ctx: any, file = SAMPLING_FILE): Page {
  return {
    id: TEMPERATURE_PAGE,
    title: TEMPERATURE_WORDS.title,
    rows: () => {
      const now = chosenTemperature(file);
      const rows: Row[] = TEMPERATURE_PRESETS.map(([v, d]) => {
        const t = v === "default" ? undefined : Number(v);
        return {
          id: `temperature:${v}`, label: t === undefined ? TEMPERATURE_WORDS.own : `${v}  ${d}`,
          value: now === t ? TEMPERATURE_WORDS.chosen : "",
          help: `${t === undefined ? TEMPERATURE_WORDS.ownHelp : d} · ${TEMPERATURE_WORDS.applies}`,
          cycle: () => saveTemperature(t, file),
        };
      });
      const other = now !== undefined && !TEMPERATURE_PRESETS.some(([v]) => Number(v) === now);
      rows.push({
        id: "temperature:other", label: TEMPERATURE_WORDS.other, value: other ? String(now) : "", changed: other,
        help: `${TEMPERATURE_WORDS.otherHelp} · ${TEMPERATURE_WORDS.applies}`,
        run: async () => {
          const text: string | undefined = await ctx.ui.input(TEMPERATURE_WORDS.prompt, now === undefined ? "" : String(now));
          if (text === undefined || !text.trim()) return;
          const t = Number(text.trim());
          if (!Number.isFinite(t) || t < TEMPERATURE_RANGE[0] || t > TEMPERATURE_RANGE[1]) { ctx.ui.notify(TEMPERATURE_WORDS.bad, "warning"); return; }
          saveTemperature(t, file);
        },
      });
      return rows;
    },
  };
}

const FOLD_AT = 0.6;                                               // share of the context window
const FOLD_STEP = 16;                                              // tool results folded at a time
// CPU and integrated-GPU installs (COS_TIER in the env file) generate ~5x slower: every thinking budget is halved
const TIER_SCALE = /^(cpu|igpu)$/.test(process.env.COS_TIER ?? "") ? 0.5 : 1;
const REQUEST_LOG = process.env.COS_REQUEST_LOG === "0" ? ""
  : process.env.COS_REQUEST_LOG || join(homedir(), ".local/state/cos/requests.jsonl");
const REQUEST_LOG_MAX = 4_000_000;                                  // bytes; the log is then moved to requests.jsonl.1
const NO_TOOLS: unknown[] = [];
const messageContentLengths = new WeakMap<object, number>();        // reused message content: serialize once
const contentLength = (content: unknown): number => {
  const value = content ?? "";
  if (typeof value === "object" && value !== null) {
    const hit = messageContentLengths.get(value);
    if (hit !== undefined) return hit;
    const n = JSON.stringify(value).length;
    messageContentLengths.set(value, n);
    return n;
  }
  return JSON.stringify(value).length;
};
export const MODE_EVENT = "cos:mode";                               // pi.events: { mode, searchCap, packs } (loop-guard, training)
export const MODES = ["quick", "research", "design", "math", "coding"] as const;
const MODE_NAMES: Record<string, string> = { code: "coding", maths: "math", mathematics: "math" };

/** the mode a name or alias stands for ("code" -> "coding"), or "" when it is none */
export function modeNamed(name: string | undefined): string {
  const a = (name ?? "").trim().toLowerCase();
  const m = MODE_NAMES[a] ?? a;
  return (MODES as readonly string[]).includes(m) ? m : "";
}

// the notes (Options › Interface › Mode notes; CART_DOCTRINE=0 turns them off): V1 (AGENTS.md only) lost 14/22 vs 17/22
const notesOn = () => get("interface.notes") !== false;
// Pi model id -> qwen-server profile (models.json lists the ids; every profile serves the alias qwen3.5-4b,
// and llama-server answers any model id, so requests need no rewriting)
const PROFILE_OF: Record<string, string> = {
  "qwen3.5-4b": "core", "qwen3.5-4b-fast": "fast", "qwen3.5-4b-abl": "abl", "qwen3.5-4b-uabl": "uabl",
};
const DEPLOYED_FILE = join(process.env.COS_TRAIN_HOME || join(homedir(), ".local/share/cos/training"), "deployed.json");

const FOUND_PROFILES = join(homedir(), ".local/share/llm-models/profiles");

/** The profile of a model id: one of the four assistants, a model found on this computer (the models extension names
 *  its found-NAME profile after the id), or a tuned one cos-train deployed (deployed.json maps its id to its
 *  tuned-NAME profile). "" when the id is none of them. */
export function profileFor(modelId: string, deployedFile = DEPLOYED_FILE, profiles = FOUND_PROFILES): string {
  if (PROFILE_OF[modelId]) return PROFILE_OF[modelId];
  if (/^found-[a-z0-9-]+$/.test(modelId) && existsSync(join(profiles, `${modelId}.conf`))) return modelId;
  try {
    const doc = JSON.parse(readFileSync(deployedFile, "utf8")) as { entries?: Array<{ id?: string; profile?: string }> };
    return doc.entries?.find((e) => e.id === modelId)?.profile ?? "";
  } catch {
    return "";
  }
}
const PROFILE_FILE = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "qwen-server", "profile");
// tie-break: the stated intent (research, design) before the domain, quick last
const ORDER = ["research", "design", "math", "coding", "quick"];
const MAX_PACKS = 2;

type Thinking = { first: number; afterTool: number; afterError: number };
export type Mode = {
  id: string; triggers: RegExp[]; explicit: RegExp[]; sticky: boolean; sampling: Record<string, number>;
  thinking: Thinking; maxTokens?: number; searchCap?: number; doctrine: string;
};
// strict: one matching trigger loads the pack only when no mode trigger matched (desktop words occur in questions)
export type Pack = { id: string; triggers: RegExp[]; mode?: string; strict: boolean; dir: string; doctrine: string };
export type Route = { mode: string; packs: string[] };
type Run = {
  prompt: string; written: Set<string>; lastWrite: Map<string, number>; verifiedOk: Map<string, number>;
  seq: number; verifyPassed: boolean; strongVote: boolean; searched: boolean; toolText: string; finalText: string;
  gates: number;
};

const freshRun = (prompt = ""): Run => ({
  prompt, written: new Set(), lastWrite: new Map(), verifiedOk: new Map(), seq: 0,
  verifyPassed: false, strongVote: false, searched: false, toolText: "", finalText: "", gates: 0,
});

export const NOTEBOOK = "COS notebook";                              // the notebook's folder in the books folder
const OUTSIDE_SEARCH = new Set(["lookup", "lookup_open", "web_search", "web_fetch"]);   // kb is already searchable

/** A notebook note for an answer found by searching: { folder: "YYYY-MM", file, body }, or null when the answer cites
 *  no link (nothing to check it against later). The file name starts "Notebook DATE", which is the title kb shows. */
export function notebookNote(question: string, answer: string, mode: string, day: string): { folder: string; file: string; body: string } | null {
  // an attachment from the panel (selected text, text read off the screen) is not part of the question
  const q = question.replace(/<(\w+) note="data the user selected[^"]*">[\s\S]*?<\/\1>/g, "").trim().replace(/\s+/g, " ");
  if (!q || /^explain this\.?$/i.test(q) || !/https?:\/\/\S+/.test(answer)) return null;
  const slug = q.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "question";
  return {
    folder: day.slice(0, 7),
    file: `Notebook ${day} ${slug}.md`,
    body: `# ${q.slice(0, 300)}\n\n_Found by COS on ${day} (${mode} mode). Check the sources before relying on it._\n\n${answer.trim().slice(0, 6000)}\n`,
  };
}

/** The books folder (LOOKUP_BOOKS in COS's env file), or "" when none is set. */
export function booksFolder(envFile = join(homedir(), ".config/cos/env")): string {
  try {
    const m = readFileSync(envFile, "utf8").match(/^\s*(?:export\s+)?LOOKUP_BOOKS=["']?([^"'\n]*)/m);
    return m ? m[1].replace(/^~(?=\/)/, homedir()).replace(/^\$HOME(?=\/)/, homedir()) : "";
  } catch {
    return "";
  }
}

const regexes = (list: unknown) => (Array.isArray(list) ? list : []).map((t: string) => new RegExp(t, "i"));

/** the modes and packs defined under ROOT (a broken definition is skipped, never breaks Pi) */
export function loadDefinitions(root = ROOT): { modes: Mode[]; packs: Pack[] } {
  const modes: Mode[] = [];
  const packs: Pack[] = [];
  const dirs = (d: string) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(d, e.name)) : []);
  for (const dir of [...dirs(root), ...dirs(join(root, "packs"))]) {
    const f = join(dir, "cartridge.json");
    if (!existsSync(f)) continue;
    try {
      const j = JSON.parse(readFileSync(f, "utf8"));
      const p = join(dir, "PROMPT.md");
      const doctrine = existsSync(p) ? readFileSync(p, "utf8").trim() : "";
      if (j.kind === "mode")
        modes.push({
          id: j.id, triggers: regexes(j.triggers), explicit: regexes(j.explicit), sticky: j.sticky !== false,
          sampling: j.sampling ?? {}, thinking: { first: 0, afterTool: 0, afterError: 0, ...(j.thinking ?? {}) },
          maxTokens: j.maxTokens, searchCap: j.searchCap, doctrine,
        });
      else if (j.kind === "pack")
        packs.push({ id: j.id, triggers: regexes(j.triggers), mode: j.mode, strict: j.strict === true, dir, doctrine });
    } catch {
      // a broken definition must not break Pi
    }
  }
  return { modes, packs };
}

/**
 * A mode with Options' Mode tuning over its cartridge.json: temperature, thinking budget (before the first step; the
 * budgets after a tool are kept, at most this), longest reply and most searches. A setting left empty keeps the mode's.
 * @param m the mode as loaded
 * @param value a setting's value (Options' settings; tests give their own)
 * @returns the mode as tuned (m itself when nothing is tuned)
 */
export function tunedMode(m: Mode, value: (id: string) => unknown = (id) => get(id)): Mode {
  const num = (k: string) => { const v = value(`mode.${m.id}.${k}`); return typeof v === "number" ? v : undefined; };
  const [temperature, thinking, maxTokens, searchCap] = [num("temperature"), num("thinking"), num("maxTokens"), num("searchCap")];
  if ([temperature, thinking, maxTokens, searchCap].every((v) => v === undefined)) return m;
  return {
    ...m,
    sampling: temperature === undefined ? m.sampling : { ...m.sampling, temperature },
    thinking: thinking === undefined ? m.thinking
      : { first: thinking, afterTool: Math.min(m.thinking.afterTool, thinking), afterError: Math.min(m.thinking.afterError, thinking) },
    maxTokens: maxTokens ?? m.maxTokens,
    searchCap: searchCap ?? m.searchCap,
  };
}

/** Lookup strictness (Options › Lookup & sources › Strictness) and what it changes in a mode. */
export const CHECKING_LEVELS = ["off", "low", "medium", "absolute"];
export const LOW_SEARCH_CAP = 2;                                  // Low: searches for the one central fact
export const ABSOLUTE_MIN_CAP = 20;                               // Absolute: each claim searched, so room for many
export const ABSOLUTE_THINKING = 1024;                            // Absolute: thinks before the first step, at least this

/** The strictness level Options sets (medium for a value it does not know). */
export function checkingLevel(value: (id: string) => unknown = (id) => get(id)): string {
  const v = String(value("lookup.strictness") ?? "medium");
  return CHECKING_LEVELS.includes(v) ? v : "medium";
}

/**
 * A mode at a strictness level: Low caps its searches at LOW_SEARCH_CAP; Absolute certainty doubles its cap (at least
 * ABSOLUTE_MIN_CAP) and thinks before the first step; Off and Medium leave it as it is (Off searches only when asked,
 * which its note says, and a search it makes has the mode's cap).
 * @param m the mode (as tuned)
 * @param level the level
 * @returns the mode at that level (m itself for Off and Medium)
 */
export function strictMode(m: Mode, level: string): Mode {
  if (level === "low") return { ...m, searchCap: Math.min(m.searchCap ?? LOW_SEARCH_CAP, LOW_SEARCH_CAP) };
  if (level === "absolute") return { ...m, searchCap: Math.max(2 * (m.searchCap ?? ABSOLUTE_MIN_CAP), ABSOLUTE_MIN_CAP),
    thinking: { ...m.thinking, first: Math.max(m.thinking.first, ABSOLUTE_THINKING) } };
  return m;
}

/** A strictness level's note (cartridges/checking/LEVEL.md), "" when it is missing. */
export function checkingNote(level: string, root = ROOT): string {
  try { return readFileSync(join(root, "checking", `${level}.md`), "utf8").trim(); } catch { return ""; }
}

const hits = (triggers: RegExp[], text: string) => triggers.reduce((n, r) => n + (r.test(text) ? 1 : 0), 0);

/**
 * the mode and packs for a prompt. forced: a pinned or one-shot mode; previous: the last prompt's route, kept for a
 * follow-up that matches nothing else when its mode is sticky
 */
export function route(modes: Mode[], packs: Pack[], text: string, previous: Route | undefined, forced?: string): Route {
  const byMode = new Map(modes.map((m) => [m.id, hits(m.triggers, text)]));
  const modeMatched = [...byMode.values()].some((n) => n > 0);
  const packHits = packs.map((p) => ({ p, n: hits(p.triggers, text) })).filter((x) => x.n > 0);
  for (const { p, n } of packHits) if (p.mode && byMode.has(p.mode)) byMode.set(p.mode, byMode.get(p.mode)! + n / 2);
  // "quickly", "briefly", "look up": a point for quick, and a reason to leave a sticky mode
  const quick = modes.find((m) => m.id === "quick");
  const explicitQuick = !!quick && hits(quick.explicit, text) > 0;
  if (explicitQuick) byMode.set("quick", byMode.get("quick")! + 1);
  const ranked = [...byMode].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || ORDER.indexOf(a[0]) - ORDER.indexOf(b[0]));
  const prev = previous && modes.find((m) => m.id === previous.mode);
  const leaveSticky = explicitQuick || packHits.some((x) => x.p.mode === "quick" && (x.n >= 2 || !x.p.strict));
  let mode: string;
  if (forced && byMode.has(forced)) mode = forced;
  else if (!ranked.length) mode = prev?.sticky ? prev.id : quick ? "quick" : modes[0]?.id ?? "";
  else if (ranked[0][0] === "quick" && prev?.sticky && !leaveSticky) mode = prev.id;
  else mode = ranked[0][0];
  // a pack loads on two matches, or on one in any mode but quick (whose short answers need no domain notes) and in its
  // own mode; a strict pack's single match counts only when no mode trigger matched. With none, a follow-up in the
  // same mode keeps the packs it had
  const oneEnough = (p: Pack) => (mode !== "quick" || p.mode === mode) && !(p.strict && modeMatched);
  const chosen = packHits.filter((x) => x.n >= 2 || oneEnough(x.p)).sort((a, b) => b.n - a.n).slice(0, MAX_PACKS).map((x) => x.p.id);
  const keep = !chosen.length && previous && previous.mode === mode ? previous.packs : chosen;
  return { mode, packs: keep };
}

/** the thinking budget for a request: 0 turns thinking off */
export function thinkingFor(t: Thinking, step: "first" | "afterTool" | "afterError", scale = TIER_SCALE): number {
  return Math.round(t[step] * scale);
}

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? (content as Array<{ type?: string; text?: string }>).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n")
    : typeof content === "string" ? content : "";

export default function (pi: ExtensionAPI) {
  let defs = { modes: [] as Mode[], packs: [] as Pack[] };
  let current: Route | undefined;
  // /mode X for the session ("" for /mode auto); undefined: Options' Mode setting decides
  let pinned: string | undefined;
  const pinOf = () => pinned ?? (() => { const m = String(get("assistant.mode") ?? "auto"); return m === "auto" ? "" : modeNamed(m); })();
  let oneShot = "";                                                  // /quick, /research, ... for one prompt
  let afterOneShot = false;                                          // the last prompt was a one-shot: route afresh
  let sent = new Set<string>();                                      // notes already in the conversation
  let lastNoted = "";                                                // the mode the last note was about
  let lastChecking = "";                                             // the strictness level the last note was about
  let lastToolFailed = false;
  let run = freshRun();
  let firstPending = false;                                          // the run's own prompt has not started yet
  // notes for prompts that joined a running run, by the prompt message's timestamp: the context hook puts each one
  // before its prompt in every request (a note steered in arrives only after the next tool calls, too late)
  let joinedNotes = new Map<number, string>();
  let cwd = process.cwd();

  const modeOf = (id: string | undefined) => { const m = defs.modes.find((x) => x.id === id); return m && strictMode(tunedMode(m), checkingLevel()); };
  const packOf = (id: string) => defs.packs.find((p) => p.id === id);
  const showMode = (ctx: any) => {
    const label = current ? `mode: ${current.mode}${pinOf() ? " (pinned)" : ""}${current.packs.length ? " · " + current.packs.join(", ") : ""}` : undefined;
    try { ctx.ui.setStatus("cos-mode", label); } catch { /* UI API mismatch: ignore */ }
  };
  const absPath = (p: string) => (p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(cwd, p));

  const showProfile = (profile: string, ctx: any) => {
    try { ctx.ui.setStatus("model-profile", profile && profile !== "core" ? `model: ${profile}` : undefined); } catch { /* UI API mismatch: ignore */ }
  };

  const currentProfile = () => { try { return readFileSync(PROFILE_FILE, "utf8").trim(); } catch { return ""; } };
  // switch the model server to the profile of the chosen model (no-op when it already runs it)
  // calls are chained on one promise so session_start and model_select never run two switches at once
  let switching: Promise<void> = Promise.resolve();
  const doSwitch = async (modelId: string | undefined, ctx: any) => {
    const want = modelId ? profileFor(modelId) : "";
    // COS_KEEP_PROFILE: cos-train evaluates a candidate profile the server runs, which no model id names
    if (!want || process.env.COS_KEEP_PROFILE === "1") return;
    if (currentProfile() === want) { showProfile(want, ctx); return; }
    try { ctx.ui.notify(`switching the model server to ${want} ...`, "info"); } catch { /* no UI */ }
    let ok = false;
    let last = "";
    try {
      const r = await pi.exec(join(homedir(), ".local/bin/qwen-server"), ["switch", want], { timeout: 240_000 });
      ok = r.code === 0;
      last = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").pop() ?? "";
    } catch (e) {
      last = `qwen-server switch failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    try { ctx.ui.notify(last || `switched to ${want}`, ok ? "info" : "warning"); } catch { /* no UI */ }
    showProfile(ok ? want : currentProfile(), ctx);
  };
  const ensureProfile = (modelId: string | undefined, ctx: any) => {
    const next = switching.then(() => doSwitch(modelId, ctx));
    switching = next.catch(() => undefined);
    return next;
  };

  pi.on("session_start", async (_e, ctx) => {
    showProfile(currentProfile(), ctx);
    defs = loadDefinitions();
    current = undefined;
    pinned = modeNamed(process.env.COS_MODE) || undefined;          // cos-job: COS_MODE=research for its one prompt
    pi.events?.emit(PAGE_EVENT, { id: TEMPERATURE_PAGE, page: temperaturePage,
      value: () => String(chosenTemperature() ?? TEMPERATURE_WORDS.own.toLowerCase()) });
    oneShot = "";
    afterOneShot = false;
    sent = new Set();
    lastNoted = "";
    lastChecking = "";
    run = freshRun();
    joinedNotes = new Map();
    cwd = ctx.cwd;
    await ensureProfile(ctx.model?.id, ctx);
  });
  pi.events?.on?.(SETTING_EVENT, (d: { id?: string }) => { if (d?.id === "assistant.mode") pinned = undefined; });
  pi.on("model_select", async (event, ctx) => {
    await ensureProfile(event.model?.id, ctx);
  });
  pi.on("session_compact", async () => {
    sent = new Set(); // the summary may have dropped the notes: send them again with the next prompt
    lastNoted = "";
    lastChecking = "";
    joinedNotes = new Map();
  });

  /** routes a prompt and announces its mode (status line, loop-guard, training); the notes it needs, or "" */
  const startPrompt = (prompt: string, ctx: any, queued: boolean): string => {
    if (!defs.modes.length) defs = loadDefinitions();
    current = route(defs.modes, defs.packs, prompt, afterOneShot ? undefined : current, oneShot || pinOf() || undefined);
    afterOneShot = !!oneShot;
    oneShot = "";
    lastToolFailed = false;
    showMode(ctx);
    const mode = modeOf(current.mode);
    pi.events?.emit(MODE_EVENT, { mode: current.mode, searchCap: mode?.searchCap, packs: current.packs, queued });
    // the strictness note holds the rule on checking facts (AGENTS.md points to it), so it is sent with notes off too:
    // once, again after compaction, and the new level's note after a change (the latest one is followed)
    const level = checkingLevel();
    const checking = level !== lastChecking ? checkingNote(level) : "";
    lastChecking = level;
    if (!notesOn() || !mode) return checking;
    // notes not yet in the conversation; a mode whose note was sent before gets a one-line reminder on a change
    const notes: string[] = [];
    for (const [key, text] of [[`mode:${mode.id}`, mode.doctrine], ...current.packs.map((p) => [`pack:${p}`, packOf(p)?.doctrine ?? ""])])
      if (text && !sent.has(key)) { sent.add(key); notes.push(text); }
    if (!notes.length && lastNoted && lastNoted !== mode.id) notes.push(`[Mode: ${mode.id} again: follow its instructions above.]`);
    lastNoted = mode.id;
    return [...notes, checking].filter(Boolean).join("\n\n");
  };

  pi.on("before_agent_start", async (event, ctx) => {
    firstPending = event.messageType === "user";
    if (event.messageType !== "user") return undefined;
    cwd = ctx.cwd;
    run = freshRun(event.prompt ?? "");
    const notes = startPrompt(run.prompt, ctx, false);
    return notes ? { message: { customType: "cartridge-doctrine", content: notes, display: false } } : undefined;
  });
  // A prompt typed or dictated while COS was answering joins the running run (Pi delivers it as a follow-up, or steers
  // it in) without a before_agent_start. Without this it kept the previous prompt's mode and run, and the notebook
  // filed the first question with the last answer. The previous prompt is finished here and the new one routed; the
  // context hook below puts the notes it needs before it (notes-first labels them). Files written earlier in the run
  // still need verify, so that tracking carries over.
  pi.on("message_start", async (event, ctx) => {
    const m = event.message as { role?: string; content?: unknown; timestamp?: number };
    if (m?.role !== "user") return undefined;
    if (firstPending) { firstPending = false; return undefined; }   // the run's own prompt: before_agent_start set it up
    finishPrompt(run);
    run = { ...freshRun(textOf(m.content)), written: run.written, lastWrite: run.lastWrite, verifiedOk: run.verifiedOk, seq: run.seq };
    const notes = startPrompt(run.prompt, ctx, true);
    if (notes && typeof m.timestamp === "number") joinedNotes.set(m.timestamp, notes);
    return undefined;
  });
  // the same notes after the same prompts in every request, so the cached prefix stays valid
  pi.on("context", async (event) => {
    if (!joinedNotes.size) return undefined;
    const out: unknown[] = [];
    let added = false;
    for (const m of event.messages as Array<{ role?: string; timestamp?: number }>) {
      const notes = m.role === "user" && typeof m.timestamp === "number" ? joinedNotes.get(m.timestamp) : undefined;
      if (notes) { out.push({ role: "custom", customType: "cartridge-doctrine", content: notes, display: false, timestamp: m.timestamp }); added = true; }
      out.push(m);
    }
    return added ? { messages: out as never } : undefined;
  });

  pi.registerCommand("mode", {
    description: "Pin a mode for this session, or let each prompt choose: /mode quick|research|design|math|code|auto",
    getArgumentCompletions: (prefix: string) =>
      [...MODES, "auto"].filter((m) => m.startsWith(prefix.trim())).map((m) => ({ value: m === "coding" ? "code" : m, label: m })),
    handler: async (args: string, ctx: any) => {
      const a = args.trim().toLowerCase();
      const m = MODE_NAMES[a] ?? a;
      if (!a) { pi.events?.emit(OPEN_EVENT, { id: "group:assistant", ctx }); return; }
      if (a === "auto") pinned = "";
      else if (!(MODES as readonly string[]).includes(m)) {
        ctx.ui.notify("mode: quick, research, design, math, code or auto", "warning"); return;
      } else pinned = m;
      const pin = pinOf();
      if (pin && current) current = { mode: pin, packs: current.mode === pin ? current.packs : [] };
      showMode(ctx);
      ctx.ui.notify(pin ? `mode: ${pin} for every prompt of this conversation (/mode auto to undo)`
        : `mode: chosen for each prompt${current ? ` (last: ${current.mode})` : ""}`, "info");
    },
  });
  for (const [cmd, mode, what] of [["quick", "quick", "a fast answer, looked up, with links"],
    ["research", "research", "a slow, thorough and cited answer"], ["design", "design", "creative options and a recommendation"],
    ["math", "math", "exact maths, computed and checked"], ["code", "coding", "code, verified by running it"]] as const)
    pi.registerCommand(cmd, {
      description: `This one prompt in ${mode} mode, ${what}: /${cmd} PROMPT`,
      handler: async (args: string, ctx: any) => {
        const text = args.trim();
        if (!text) { ctx.ui.notify(`usage: /${cmd} PROMPT`, "warning"); return; }
        // while COS answers, Pi refuses a new prompt: the mode would then go to the next prompt typed instead
        if (ctx.isIdle?.() === false) { ctx.ui.notify(`COS is still answering: send /${cmd} PROMPT when it has finished`, "warning"); return; }
        oneShot = mode;
        pi.sendUserMessage(text);
      },
    });

  pi.registerCommand("temperature", {
    description: "Show or set how varied the model's answers are: /temperature 0.2 (focused) to 1.0 (creative), or default",
    getArgumentCompletions: (prefix: string) =>
      TEMPERATURE_PRESETS.filter(([v]) => v.startsWith(prefix.trim())).map(([v, d]) => ({ value: v, label: v, description: d })),
    handler: async (args: string, ctx: any) => {
      const a = args.trim().toLowerCase();
      if (!a) { pi.events?.emit(OPEN_EVENT, { id: TEMPERATURE_PAGE, ctx }); return; }
      if (a === "default") {
        saveTemperature(undefined);
        ctx.ui.notify("temperature: each mode's own", "info"); return;
      }
      const t0 = Number(a);
      if (!Number.isFinite(t0) || t0 < TEMPERATURE_RANGE[0] || t0 > TEMPERATURE_RANGE[1]) {
        ctx.ui.notify(`temperature: a number from ${TEMPERATURE_RANGE[0]} to ${TEMPERATURE_RANGE[1]}, or default`, "warning"); return;
      }
      saveTemperature(t0);
      const t = chosenTemperature();
      ctx.ui.notify(t === undefined ? "temperature: each mode's own; /temperature 0.2 to 1.0 changes it"
        : `temperature: ${t} for every answer (/temperature default to undo)`, "info");
    },
  });

  // one line per model request, so cache_report.py can name the cause of each prompt re-read
  let logDirReady = false;
  let lastHead: { tools: unknown; system: unknown; head: string } | null = null;
  const logRequest = (p: Record<string, unknown>, purpose: string, ctx: any) => {
    if (!REQUEST_LOG || get("memory.requestLog") === false) return;
    try {
      const msgs = Array.isArray(p.messages) ? (p.messages as Array<{ role?: string; content?: unknown }>) : [];
      const system = msgs.find((m) => m.role === "system")?.content ?? "";
      const tools = p.tools ?? NO_TOOLS;
      let head: string;
      if (lastHead && lastHead.tools === tools && lastHead.system === system) head = lastHead.head;
      else {
        head = createHash("sha1").update(JSON.stringify(tools) + "\u0000" + JSON.stringify(system)).digest("hex").slice(0, 12);
        lastHead = { tools, system, head };
      }
      let session = "";
      try { session = ctx?.sessionManager?.getSessionId?.() ?? ""; } catch { /* no session */ }
      if (!logDirReady) { mkdirSync(dirname(REQUEST_LOG), { recursive: true }); logDirReady = true; }
      try { if (statSync(REQUEST_LOG).size > REQUEST_LOG_MAX) renameSync(REQUEST_LOG, REQUEST_LOG + ".1"); } catch { /* no log yet */ }
      appendFileSync(REQUEST_LOG, JSON.stringify({ t: new Date().toISOString(), session, mode: current?.mode ?? "",
        packs: current?.packs ?? [], purpose, messages: msgs.length, head }) + "\n");
    } catch { /* the log is best-effort */ }
  };

  // per-request output limit, sampling and thinking budget for the local llama.cpp model
  pi.on("before_provider_request", (event, ctx) => {
    const p = event.payload as Record<string, unknown> | undefined;
    if (!p || typeof p.model !== "string" || !/qwen/i.test(p.model)) return undefined;
    const out: Record<string, unknown> = { ...p };
    // a tuned model id, its deployed profile, or the profile the server runs (COS_KEEP_PROFILE evaluations) is a LoRA
    // profile: llama.cpp prompt-cache reuse there can repeat an earlier answer, so requests must not cache
    const tuned = /-tuned-/i.test(p.model) || profileFor(p.model).startsWith("tuned-") || currentProfile().startsWith("tuned-");
    if (tuned) out.cache_prompt = false;
    const msgs = Array.isArray(p.messages) ? (p.messages as { role?: string }[]) : [];
    const agentTurn = Array.isArray(p.tools) && p.tools.length > 0;  // summaries and other one-off requests carry no tools
    const afterTool = msgs.length > 0 && msgs[msgs.length - 1].role === "tool";
    logRequest(p, !agentTurn ? "summary" : afterTool ? "tool" : "turn", ctx);
    const kwargs = (p.chat_template_kwargs ?? {}) as Record<string, unknown>;
    // a LoRA adapter is trained on replies after an empty think block (cartridges/train, thinking "empty"): asked with
    // thinking on, a tuned model can write its whole answer inside the thinking and the person sees nothing
    if (tuned) out.chat_template_kwargs = { ...kwargs, enable_thinking: false };
    const thinkingAllowed = !tuned && kwargs.enable_thinking !== false;   // Pi's thinking level "off" always wins
    if (!agentTurn) {
      // a summary needs no reasoning, and reading the whole conversation is slow enough already
      if (thinkingAllowed && "enable_thinking" in kwargs) out.chat_template_kwargs = { ...kwargs, enable_thinking: false };
      return (out.chat_template_kwargs || out.cache_prompt === false) ? out : undefined;
    }
    const limit = ctx?.model?.maxTokens;
    if (typeof limit === "number" && typeof p.max_tokens === "number" && p.max_tokens < limit) out.max_tokens = limit;
    const mode = modeOf(current?.mode);
    if (mode) {
      Object.assign(out, mode.sampling);
      if (mode.maxTokens && typeof out.max_tokens === "number") out.max_tokens = Math.min(out.max_tokens, mode.maxTokens);
      if (thinkingAllowed) {
        // after a tool result the model mostly decides the next step: long thinking there was rare and mostly runaway;
        // after a failed tool it has something to work out
        const budget = thinkingFor(mode.thinking, !afterTool ? "first" : lastToolFailed ? "afterError" : "afterTool");
        if (budget > 0) { out.thinking_budget_tokens = budget; out.chat_template_kwargs = { ...kwargs, enable_thinking: true }; }
        else out.chat_template_kwargs = { ...kwargs, enable_thinking: false };
      }
    }
    // the person's choice wins over the mode's: Mode tuning's temperature for this mode, else Temperature's
    const own = mode ? get(`mode.${mode.id}.temperature`) : undefined;
    const temperature = typeof own === "number" ? own : chosenTemperature();
    if (temperature !== undefined) out.temperature = temperature;
    return out;
  });

  pi.on("tool_call", async () => {
    lastToolFailed = false;                                         // a new step: only its own results count
    return undefined;
  });

  pi.on("tool_result", async (event) => {
    const input = (event.input ?? {}) as Record<string, unknown>;
    const out = textOf(event.content);
    if (event.isError || /^(FAIL|ERROR|error:)/m.test(out)) lastToolFailed = true;
    if (run.toolText.length < 400_000) run.toolText += "\n" + out;
    const name = event.toolName;
    if ((name === "write" || name === "edit") && typeof input.path === "string") {
      const p = absPath(input.path);
      run.written.add(p);
      run.lastWrite.set(p, ++run.seq);
    }
    if (name === "pyrun" && typeof input.path === "string") {          // running a script verifies it
      const p = absPath(input.path);
      if (!/^FAIL/m.test(out) && !/no such file/.test(out)) run.verifiedOk.set(p, ++run.seq);
    }
    if (name === "verify" && typeof input.path === "string") {
      const p = absPath(input.path);
      const ok = /^(OK|PASS|VERIFIED|RAN: exit code 0)|verification is COMPLETE/m.test(out) && !/^FAIL/m.test(out);
      if (ok) { run.verifiedOk.set(p, ++run.seq); run.verifyPassed = true; }
      else run.verifiedOk.delete(p);
    }
    if (name === "vote" && !event.isError && /\(STRONG\)/.test(out)) run.strongVote = true;
    const failedCard = event.isError || /^lookup failed/.test(out) || (event as { details?: { tier?: string } }).details?.tier === "ERROR";
    if (OUTSIDE_SEARCH.has(name) && !failedCard) run.searched = true;
    return undefined;
  });

  pi.on("message_end", async (event) => {
    const m = event.message as { role?: string; content?: unknown };
    if (m?.role === "assistant") {
      const t = textOf(m.content).trim();
      if (t) run.finalText = t;
    }
    return undefined;
  });

  pi.on("agent_before_settle", async (event) => {
    if (event.outcome !== "completed" || run.gates >= MAX_GATES || !run.prompt) return undefined;
    const issues: string[] = [];
    // 1. every written source file must have passed verify after its last change
    const unverified = [...run.written].filter(
      (p) => p.startsWith(cwd + "/") && VERIFIABLE.has(extname(p).toLowerCase()) &&      // project files only, not /tmp scratch
        !((run.verifiedOk.get(p) ?? 0) > (run.lastWrite.get(p) ?? 0)),
    );
    if (unverified.length)
      issues.push(`These files were written but have not passed verify since their last change: ${unverified.join(", ")}. Call verify on each and fix them until they pass.`);
    // 2. hardware addresses in the answer must come from a tool result (or the user's prompt)
    if (current?.packs.some((id) => id === "c99" || id.startsWith("asm-"))) {
      const seen = (run.toolText + "\n" + run.prompt).toLowerCase();
      const hex = [...new Set((run.finalText.match(/0x[0-9a-fA-F]{6,8}\b/g) ?? []).map((h) => h.toLowerCase()))];
      const norm = (h: string) => h.replace(/^0x0*/, "");
      const missing = hex.filter((h) => !new RegExp(`0x0*${norm(h)}\\b`).test(seen));
      if (missing.length)
        issues.push(`These addresses/values in your answer did not appear in any tool result: ${missing.slice(0, 6).join(", ")}. Check each with esp_reg / isa / kb_search, correct it, or mark it as unverified.`);
    }
    if (!issues.length) return undefined;
    run.gates += 1;
    issues.push("After fixing this, restate your complete final answer (not just the check result), with the ANSWER: line if the question asked for one.");
    return {
      entries: [...(event.entries ?? []), { type: "custom_message", customType: "cartridge-gate", content: issues.join("\n"), display: false }],
      continue: true,
    };
  });

  pi.on("agent_settled", async (event) => {
    firstPending = false;
    if (!(event as { aborted?: boolean }).aborted) finishPrompt(run);
  });

  /** an answered prompt's keepsakes: its notebook note (an answer found by searching) and its casebook entry (a verified
   *  solution), both best-effort */
  function finishPrompt(r: Run): void {
    // Options › Memory & keepsakes; evaluations set CART_NO_CASEBOOK=1 to keep nothing at all
    if (process.env.CART_NO_CASEBOOK === "1") return;
    if (current && r.finalText && r.searched && get("memory.notebook") !== false) {
      const books = booksFolder();
      const note = books && existsSync(books) ? notebookNote(r.prompt, r.finalText, current.mode, new Date().toLocaleDateString("en-CA")) : null;
      if (note) {
        try {
          const dir = join(books, NOTEBOOK, note.folder);
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, note.file), note.body);
          // indexed at once (an unchanged library takes well under a second), without holding up the next prompt
          pi.exec(join(homedir(), ".local/bin/books-index"), [], { timeout: 120_000 }).catch(() => undefined);
        } catch {
          // the notebook is best-effort
        }
      }
    }
    if (!current || !r.finalText || !(r.verifyPassed || r.strongVote) || get("memory.casebook") === false) return;
    try {
      // the first pack's casebook (data stays under DATA even when definitions come from a snapshot), else the mode's
      const dir = current.packs.length ? join(DATA, "packs", current.packs[0], "casebook") : join(DATA, current.mode, "casebook");
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const body = `# Solved case (${[current.mode, ...current.packs].join("+")}, ${new Date().toISOString().slice(0, 10)})\n\n## Question\n${r.prompt.slice(0, 1500)}\n\n## Verified answer\n${r.finalText.slice(0, 3500)}\n`;
      writeFileSync(join(dir, `${stamp}.md`), body);
    } catch {
      // the casebook is best-effort
    }
  }

  // fold old tool output in chunks of FOLD_STEP once the context is ~60% full; the fold point only moves every
  // FOLD_STEP tool results, so the cached prefix stays valid in between (the server resumes from the nearest
  // context checkpoint before the fold point). The estimate is taken over the unfolded
  // messages plus the system prompt, so folding never lowers it and a fold is never undone by the next request.
  pi.on("context", async (event, ctx) => {
    const msgs = event.messages as Array<{ role?: string; toolName?: string; content?: unknown }>;
    const window = ctx?.model?.contextWindow ?? 24_576;
    let prompt = 0;
    try { prompt = ctx.getSystemPrompt().length; } catch { /* no prompt available: messages only */ }
    const est = (prompt + msgs.reduce((n, m) => n + contentLength(m.content), 0)) / 3.5;
    if (est < FOLD_AT * window) return undefined;
    const idx = msgs.map((m, i) => (m.role === "toolResult" ? i : -1)).filter((i) => i >= 0);
    const cut = Math.floor((idx.length - 6) / FOLD_STEP) * FOLD_STEP;
    if (cut <= 0) return undefined;
    for (const i of idx.slice(0, cut)) {
      const m = msgs[i];
      const t = textOf(m.content).replace(/\s+/g, " ").slice(0, 240);
      m.content = [{ type: "text", text: `[old ${m.toolName ?? "tool"} output folded to save context: ${t} ...]` }];
    }
    return { messages: msgs };
  });
}

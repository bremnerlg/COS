/**
 * loop-guard: keeps a small local model (24K context) out of the two traps seen in testing.
 *
 * 1. Repeats: a call is a "repeat" when the exact same tool + arguments was already issued and
 *    nothing has changed the workspace since (no write/edit, no mutating bash). The 3rd identical
 *    repeat is blocked with an explanation. After MAX_BLOCKS blocks in a row or MAX_RUN_BLOCKS blocks in
 *    one prompt (the model was seen interleaving repeats with new calls) every tool is disabled until the
 *    next user prompt, so the model must answer. A disabled tool stays declared to the model and its calls are
 *    blocked: changing the tool list would rewrite the head of the prompt and make the server read the whole
 *    conversation again. Only a model that calls disabled tools more than MAX_DISABLED_CALLS times is stopped.
 * 2. Context floods: `read` of a large file without a small `limit` is blocked with instructions
 *    to grep first (a single read of a 7,000-line header used 13K of the 24K context).
 * 3. Search guard (lookup / kb_search / lookup_open / kb_page): the 4B model repeated the same search 5-7
 *    times, ignored blocks, and then the repeat rule killed the run with no answer. Now, per session:
 *    - every lookup/kb_search query is remembered (normalized token set); a near-duplicate (see isNearDup)
 *      is rewritten before it runs: first by asking the local model for 3 other queries (max 2 per prompt),
 *      falling back to the keywords of the original; the result gets a note saying what was really searched.
 *    - when nothing new can be found (or after the mode's search cap, MAX_SEARCHES by default) the call is
 *      blocked WITHOUT terminate, the reason lists the earlier searches, and lookup/kb_search are disabled for
 *      the rest of the prompt, so the model has to answer. They come back at the next prompt.
 *    - an exact repeat of lookup_open/kb_page is blocked with the cached text as the reason (tool_call cannot
 *      return a result, so the "block" text is the page itself).
 *    These blocks do not count towards the block limits of rule 1. Too many opens / repeated opens disable
 *    every tool, like rule 1.
 *    The pure helpers (normalize, isNearDup, pickCandidate, ...) are named exports so tests can import them.
 * 4. Large results: web_search asks for at most WEB_RESULTS results, web output is cut to WEB_MAX characters and
 *    any other result to MAX_RESULT (head and tail kept).
 * 5. Web rate limit: when web_search fails on a rate limit (Exa's free search runs out), its error is replaced by where
 *    to search instead, the locally downloaded material (lookup, kb_search: the ones installed), and every web_search
 *    call is blocked with the same words for WEB_REST_MS, across prompts and sessions: the 4B model otherwise retried
 *    the same search on web_search, which failed the same way. web_fetch reads a page without the search and stays.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

// ===== search guard: pure helpers (exported for tests; no TS-only syntax so Node can strip types) =====
const STOP = new Set(
  ("a an the of in on at to for from by with and or is are was were be been do does did can could should would " +
    "it its this that these those as into than then there their they i me my you your we our how what which who " +
    "whom why when where whose not no please tell give show find get use using used via per vs").split(" "),
);
const FILLER = new Set(
  ("specific specifically steps step involved involve process required require requirement explain explanation " +
    "details detail information info about cite citation source sources page pages exact exactly overview " +
    "describe description definition basic general").split(" "),
);
const FILLER_PHRASES = /\b(what is|what are|what's|how does|how do|how to|steps involved|tell me about)\b/g;

/** crude stemmer: strip -ing/-ed/-es/-ly/-s when at least 3 letters remain */
export function stem(w) {
  if (w.length < 5 && !/s$/.test(w)) return w;
  const cut = (suffix) => (w.endsWith(suffix) && w.length - suffix.length >= 3 ? w.slice(0, -suffix.length) : null);
  let r = cut("ing") ?? cut("ed") ?? cut("ly");
  if (r) return r;
  if (/(s|x|z|ch|sh)es$/.test(w) && (r = cut("es"))) return r;
  if (!w.endsWith("ss") && (r = cut("s"))) return r;
  return w;
}

/** lowercase, drop punctuation / stopwords / filler, stem; keeps numbers and identifiers (esp32, gpio) */
export function normalize(q) {
  const t = String(q ?? "")
    .toLowerCase()
    .replace(FILLER_PHRASES, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w) && !FILLER.has(w));
  return new Set(t.map(stem));
}

/** Jaccard >= 0.6, or the smaller set (>= 2 tokens) is contained in the larger. Empty sets: only equal raw text. */
export function isNearDup(a, b, rawA, rawB) {
  if (a.size === 0 || b.size === 0) {
    return a.size === b.size && rawA !== undefined && rawB !== undefined && String(rawA).trim().toLowerCase() === String(rawB).trim().toLowerCase();
  }
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const t of small) if (large.has(t)) inter += 1;
  if (inter === small.size && small.size >= 2) return true;
  return inter / (a.size + b.size - inter) >= 0.6;
}

/** first candidate that is not a near-duplicate of any earlier query (and not empty), else null */
export function pickCandidate(earlier, candidates) {
  const prev = earlier.map((e) => [normalize(e), e]);
  for (const c of candidates ?? []) {
    if (typeof c !== "string") continue;
    const n = normalize(c);
    if (n.size === 0) continue;
    if (!prev.some(([pn, pr]) => isNearDup(n, pn, c, pr))) return c.trim();
  }
  return null;
}

/** keywords-only version of a query (fallback when the model cannot propose alternatives) */
export const keywordQuery = (q) => [...normalize(q)].join(" ");

/** short result titles: first 3 non-empty lines, each cut to 150 chars */
export function resultTitles(text) {
  return String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3).map((l) => l.slice(0, 150));
}

/** the model server's Authorization header from the key qwen-server makes; none before the key exists */
export function serverAuth(): Record<string, string> {
  try {
    return { authorization: `Bearer ${readFileSync(join(homedir(), ".config/cos/server.key"), "utf8").trim()}` };
  } catch {
    return {};
  }
}

/** ask the local model for 3 alternative queries; returns [] on any failure */
export async function proposeQueries(prompt, tool, earlier, signal) {
  const base = process.env.SEARCH_GUARD_URL ?? "http://127.0.0.1:9931";
  const sigs = [AbortSignal.timeout(15_000), signal].filter(Boolean);
  try {
    const r = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", ...serverAuth() },
      signal: sigs.length > 1 ? AbortSignal.any(sigs) : sigs[0],
      body: JSON.stringify({
        messages: [
          {
            role: "user",
            content:
              `A search (${tool}) keeps returning the same results. The user asked: "${String(prompt).slice(0, 500)}"\n` +
              `Queries already tried: ${earlier.map((e) => `"${e}"`).join("; ")}\n` +
              `Give 3 different search queries: synonyms, broader or narrower terms, or the technical name. Keywords only, no sentences.`,
          },
        ],
        chat_template_kwargs: { enable_thinking: false },
        cache_prompt: false, // one-off: keep the server's prompt cache for the conversation
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "q",
            schema: { type: "object", properties: { queries: { type: "array", items: { type: "string" }, minItems: 3, maxItems: 3 } }, required: ["queries"] },
          },
        },
        temperature: 0.8,
        max_tokens: 150,
      }),
    });
    const j = await r.json();
    const q = JSON.parse(j.choices[0].message.content).queries;
    return Array.isArray(q) ? q.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const MAX_SEARCHES = 10; // executed lookup + kb_search calls per prompt; the 11th triggers "answer now"
const MODE_EVENT = "cos:mode"; // the cartridges extension's mode for each prompt: { mode, searchCap }
// web tools (Omarchy's web_search and web_fetch): their raw output averaged 6,000 characters, each read again on every
// later request; fewer results and a tighter cap, tighter still on CPU and integrated-GPU installs (COS_TIER)
const WEB_TOOLS = ["web_search", "web_fetch"];
const WEB_RESULTS = 4;
const WEB_MAX = /^(cpu|igpu)$/.test(process.env.COS_TIER ?? "") ? 2000 : 3000;
const WEB_LIMITED = /rate limit|\b429\b/i; // a web_search error that says the search backend is rate-limited
const WEB_REST_MS = 15 * 60_000; // how long web_search rests after a rate limit
// the local search tools, with what each searches, named instead of web_search while it rests
const LOCAL_SEARCH: Array<[string, string]> = [
  ["lookup", "the downloaded Wikipedia and Stack Exchange copies"],
  ["kb_search", "your notes, books and documentation"],
];
const MAX_REPHRASES = 2; // auto-rephrases per prompt
const SEARCH_TOOLS = ["lookup", "kb_search"];
const OPEN_TOOLS = ["lookup_open", "kb_page"];
const MAX_OPENS = 12; // lookup_open + kb_page calls per prompt
const MAX_OPENS_AFTER_ANSWER_NOW = 3; // reads still allowed after "answer now" (to read cited sources)
const MAX_OPEN_REPEATS = 2; // exact repeats of an open per prompt before all search tools go away
const QUERY_FIELD = { lookup: "question", kb_search: "query" };
const textOf = (content) => (content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n");

const REPEAT_LIMIT = 2; // allow the same call twice, block the third
const MAX_DISABLED_CALLS = 3; // calls to a disabled tool in one prompt before the run is stopped
const MAX_BLOCKS = 6; // consecutive blocks before giving up on the run
const MAX_RUN_BLOCKS = 5; // total blocks in one prompt before giving up
const READ_MAX_LINES = 250; // larger files must be read with offset/limit
const READ_MAX_LIMIT = 200; // clamp for explicit limits
const MUTATING_BASH = /(sed\s+-i|\bmv\s|\brm\s|\bcp\s|\btee\b|>|cargo\s+(new|init|add|remove|fix|fmt)|git\s+(clone|checkout|apply|reset))/;

// line count without reading huge files into memory (> 2 MB: estimate from the size). Small files are counted in
// 64 KB chunks and cached by path size+mtime, so repeated reads of the same file do no I/O.
const lineCounts = new Map<string, { size: number; mtimeMs: number; lines: number }>();
const LINE_CACHE_MAX = 64;
function lineCount(path: string, st: { size: number; mtimeMs: number }): number {
  if (st.size > 2_000_000) return Math.round(st.size / 40);
  const hit = lineCounts.get(path);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.lines;
  let lines = 1, fd = -1;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let n: number;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0)
      for (let i = 0; i < n; i++) if (buf[i] === 10) lines++;
  } catch {
    return readFileSync(path, "utf8").split("\n").length;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ }
  }
  if (lineCounts.size >= LINE_CACHE_MAX) lineCounts.delete(lineCounts.keys().next().value!);
  lineCounts.set(path, { size: st.size, mtimeMs: st.mtimeMs, lines });
  return lines;
}

export default function (pi: ExtensionAPI) {
  let epoch = 0; // bumps whenever the workspace may have changed
  let webRestUntil = 0; // web_search is blocked until this time (ms) after a rate limit; kept across sessions
  let blocksInARow = 0;
  let blocksThisRun = 0;
  let callsSinceVerifyOk = -1; // -1: no passing verify yet in this prompt
  let nudged = false;
  const seen = new Map<string, { epoch: number; count: number }>();

  // search guard state: memory lives for the whole session, counters per prompt
  type Entry = { tokens: Set<string>; raw: string; book: unknown; titles: string[] };
  const mem: Record<string, Entry[]> = { lookup: [], kb_search: [] };
  const opened = new Map<string, string>(); // exact-reference cache: tool + args -> result text
  const rewrites = new Map<string, { original: string; replacement: string; earlier: string[] }>();
  const pending = new Map<string, { entry?: Entry; openKey?: string }>(); // toolCallId -> where to store the result
  let userPrompt = "";
  let searchesThisPrompt = 0;
  let maxSearches = MAX_SEARCHES; // the current mode's cap (quick searches little, research a lot)
  pi.events?.on(MODE_EVENT, (data: unknown) => {
    const cap = (data as { searchCap?: unknown } | undefined)?.searchCap;
    maxSearches = typeof cap === "number" && cap > 0 ? cap : MAX_SEARCHES;
  });
  let rephrasesThisPrompt = 0;
  // tools turned off for the rest of this prompt. They stay declared to the model: a change of the tool list
  // rewrites the head of the prompt and makes the server read the whole conversation again. Calls are blocked instead.
  const disabled = new Set<string>();
  let allDisabled = false;
  let disabledCalls = 0;
  let opensThisPrompt = 0;
  let openRepeatsThisPrompt = 0;
  let opensAfterAnswerNow = -1; // -1: "answer now" not reached in this prompt

  // turn back on the tools "answer now" / block() turned off
  const restoreTools = () => {
    disabled.clear();
    allDisabled = false;
    disabledCalls = 0;
  };
  const reset = () => {
    restoreTools();
    epoch = 0;
    blocksInARow = 0;
    blocksThisRun = 0;
    seen.clear();
    mem.lookup = [];
    mem.kb_search = [];
    opened.clear();
    rewrites.clear();
    pending.clear();
  };
  pi.on("session_start", async () => reset());
  /** counters and limits are per prompt: a new prompt starts them afresh and gives back the tools turned off */
  const newPrompt = (text: string) => {
    blocksThisRun = 0;
    blocksInARow = 0;
    seen.clear(); // repeat counters are per prompt
    callsSinceVerifyOk = -1;
    nudged = false;
    userPrompt = text;
    searchesThisPrompt = 0;
    rephrasesThisPrompt = 0;
    opensThisPrompt = 0;
    openRepeatsThisPrompt = 0;
    opensAfterAnswerNow = -1;
    restoreTools();
  };
  pi.on("before_agent_start", async (event) => {
    if (event.messageType === "user") newPrompt(String((event as { prompt?: string }).prompt ?? ""));
    return undefined;
  });
  // a prompt typed or dictated while COS answers joins the running run without a before_agent_start: here it starts
  // with a search cap and tools of its own, not the previous prompt's spent ones
  pi.on("message_start", async (event) => {
    const m = event.message as { role?: string; content?: unknown };
    if (m?.role !== "user") return;
    newPrompt(typeof m.content === "string" ? m.content : Array.isArray(m.content) ? textOf(m.content) : "");
  });

  // "answer now": block without terminate and turn the search tools off for the rest of this prompt
  // all=true turns every tool off (the model was seen re-opening the same missing page 100+ times)
  const answerNow = (why: string, all = false) => {
    if (all) allDisabled = true;
    else for (const t of SEARCH_TOOLS) disabled.add(t);
    if (opensAfterAnswerNow < 0) opensAfterAnswerNow = 0;
    const lines: string[] = [];
    for (const t of SEARCH_TOOLS)
      for (const e of mem[t]) lines.push(`- ${t} "${e.raw}"${e.titles.length ? ": " + e.titles.join(" | ") : ""}`);
    return {
      block: true,
      terminate: false,
      reason:
        `search-guard: ${why} Searching is now disabled for this question. Searches so far:\n${lines.join("\n")}\n` +
        `Answer now from these; say what could not be found.`,
    };
  };

  // too many blocks: instead of terminating (a silent stop with no answer), turn every tool off so the model
  // has to write its answer; tools come back at the next user prompt
  const block = (reason: string) => {
    blocksInARow += 1;
    blocksThisRun += 1;
    if (blocksInARow < MAX_BLOCKS && blocksThisRun < MAX_RUN_BLOCKS) return { block: true, terminate: false, reason };
    allDisabled = true;
    return {
      block: true,
      terminate: false,
      reason:
        reason +
        " Too many blocked calls: all tools are now disabled for this question. Write your final answer now from " +
        "what you already have, and say clearly what you could not find or verify.",
    };
  };

  // where to search while web_search rests: the local search tools the model has (installed, and not turned off with
  // /source), or to answer without the web
  const localInstead = () => {
    const installed = new Set(pi.getActiveTools?.() ?? (pi.getAllTools?.() ?? []).map((t: { name: string }) => t.name));
    const local = LOCAL_SEARCH.filter(([name]) => installed.has(name)).map(([name, what]) => `${name} (${what})`);
    const until = new Date(webRestUntil).toTimeString().slice(0, 5);
    return `web-guard: the web search is rate-limited, so web_search is off until ${until}. ` + (local.length
      ? `Search the locally downloaded material instead: ${local.join(" or ")}. Do not call web_search again.`
      : "No local search is installed: answer from what you already have, and say the web could not be searched.");
  };

  pi.on("tool_call", async (event, ctx) => {
    const input = (event.input ?? {}) as Record<string, unknown>;
    if (event.toolName === "web_search" && !(Number(input.num_results) <= WEB_RESULTS)) input.num_results = WEB_RESULTS;

    // --- tools turned off for this prompt: block; a model that keeps calling them is stopped -------------
    if (allDisabled || disabled.has(event.toolName)) {
      disabledCalls += 1;
      return {
        block: true,
        terminate: disabledCalls > MAX_DISABLED_CALLS,
        reason: allDisabled
          ? "All tools are disabled for this question. Write your final answer now from what you already have, " +
            "and say clearly what you could not find or verify."
          : `search-guard: ${event.toolName} is disabled for this question. Answer now from the searches so far; ` +
            "say what could not be found.",
      };
    }

    // --- web search rate-limited: the same answer for every call until it rests no longer -------------
    if (event.toolName === "web_search" && Date.now() < webRestUntil) {
      disabledCalls += 1;
      return { block: true, terminate: disabledCalls > MAX_DISABLED_CALLS, reason: localInstead() };
    }

    // --- wrap-up nudge: a passing verify followed by 6 more calls without any file change -------
    if (callsSinceVerifyOk >= 0 && event.toolName !== "write" && event.toolName !== "edit") {
      callsSinceVerifyOk += 1;
      if (callsSinceVerifyOk > 6 && !nudged) {
        nudged = true;
        return block(
          "loop-guard: your solution already passed verify and nothing has changed since. Stop testing and " +
            "exploring: write your final answer now (code, explanation, and the sources you used).",
        );
      }
    }

    // --- large-file reads -------------------------------------------------------------------
    if (event.toolName === "read") {
      const p = String(input.path ?? "");
      const full = p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(ctx.cwd, p);
      const limit = Number(input.limit ?? 0);
      try {
        const st = statSync(full);
        if (st.isFile() && st.size > 12_000) {
          const lines = lineCount(full, st);
          if (lines > READ_MAX_LINES) {
            if (!limit) {
              const hint = /\/register\/soc\/\w+_reg\.h$/.test(full)
                ? " For ESP32 registers run `esp-reg NAME` instead: it prints the address and bit fields."
                : "";
              return block(
                `loop-guard: ${p} has ${lines} lines, too big for your context. Find the lines you need with ` +
                  `\`grep -n 'NAME' ${p} | head -20\`, then read only that part: read with offset=<line> and ` +
                  `limit<=${READ_MAX_LIMIT}.${hint}`,
              );
            }
            if (limit > READ_MAX_LIMIT) input.limit = READ_MAX_LIMIT; // clamp silently
          }
        }
      } catch {
        // missing file etc.: let the read tool report it
      }
    }

    // --- bash dumps of large files (cat FILE without a narrowing filter) ------------------------
    if (event.toolName === "bash") {
      const cmd = String(input.command ?? "");
      const m = cmd.match(/^\s*cat\s+([^\s|;&<>]+)\s*(?:2>\S+)?\s*$/) ?? cmd.match(/^\s*cat\s+([^\s|;&<>]+)\s*\|\s*(?:less|more|cat)\b/);
      if (m) {
        const p = m[1];
        const full = p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(ctx.cwd, p);
        try {
          const st = statSync(full);
          if (st.isFile() && st.size > 12_000) {
            const lines = lineCount(full, st);
            if (lines > READ_MAX_LINES) {
              return block(
                `loop-guard: ${p} has ${lines} lines, too big to print. Use \`grep -n 'NAME' ${p} | head -20\` and then ` +
                  `read only the lines you need (read with offset/limit). For ESP32 registers use the esp_reg tool.`,
              );
            }
          }
        } catch {
          // let bash report missing files
        }
      }
    }

    // --- search guard: lookup / kb_search near-duplicates, lookup_open / kb_page exact repeats -----
    if (OPEN_TOOLS.includes(event.toolName)) {
      const sorted = Object.fromEntries(Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1)));
      if (typeof sorted.ref === "string") sorted.ref = sorted.ref.trim().replace(/^<|>$/g, "");
      const okey = `${event.toolName} ${JSON.stringify(sorted)}`;
      const cached = opened.get(okey);
      if (cached !== undefined) {
        openRepeatsThisPrompt += 1;
        if (openRepeatsThisPrompt > MAX_OPEN_REPEATS) return answerNow("You keep re-opening the same reference.", true);
        return { block: true, terminate: false, reason: "[search-guard: you already opened this; here it is again]\n" + cached.slice(0, 6000) };
      }
      opensThisPrompt += 1;
      if (opensAfterAnswerNow >= 0) opensAfterAnswerNow += 1;
      if (opensThisPrompt > MAX_OPENS || opensAfterAnswerNow > MAX_OPENS_AFTER_ANSWER_NOW)
        return answerNow("Enough sources have been opened for this question.", true);
      pending.set(event.toolCallId, { openKey: okey });
      blocksInARow = 0;
      return undefined;
    }
    if (SEARCH_TOOLS.includes(event.toolName)) {
      const tool = event.toolName;
      const field = QUERY_FIELD[tool as "lookup" | "kb_search"];
      const raw = String(input[field] ?? "");
      const book = tool === "kb_search" ? input.book : undefined;
      if (searchesThisPrompt >= maxSearches) return answerNow(`${maxSearches} searches were already made for this question.`);
      const dupOf = (q: string, b: unknown) => {
        const n = normalize(q);
        return mem[tool].some((e) => e.book === b && isNearDup(n, e.tokens, q, e.raw));
      };
      const start = (q: string, b: unknown) => {
        const entry: Entry = { tokens: normalize(q), raw: q, book: b, titles: [] };
        mem[tool].push(entry);
        pending.set(event.toolCallId, { entry });
        searchesThisPrompt += 1;
        blocksInARow = 0;
      };
      if (!dupOf(raw, book)) {
        start(raw, book);
        return undefined;
      }
      // near-duplicate: rewrite it (max MAX_REPHRASES per prompt), else tell the model to answer
      if (rephrasesThisPrompt < MAX_REPHRASES) {
        rephrasesThisPrompt += 1;
        const earlier = mem[tool].filter((e) => e.book === book || e.book === undefined).map((e) => e.raw);
        const fresh = (q: string) => !dupOf(q, undefined) && normalize(q).size > 0;
        const proposed = await proposeQueries(userPrompt, tool, earlier, ctx.signal);
        let pick = pickCandidate(earlier, proposed.filter(fresh));
        if (!pick && proposed.length === 0) {
          const kw = keywordQuery(raw);
          if (kw && fresh(kw)) pick = kw;
        }
        if (pick) {
          rewrites.set(event.toolCallId, { original: raw, replacement: pick, earlier });
          input[field] = pick;
          delete input.scope;
          delete input.book;
          start(pick, undefined);
          return undefined;
        }
      }
      return answerNow(`"${raw}" was already searched and no new variation is possible.`);
    }

    // --- repeated identical calls ----------------------------------------------------------
    const key = `${event.toolName} ${JSON.stringify(input)}`;
    // "2>/dev/null", "2>&1" and "&>/dev/null" are not file writes (the old check treated them as mutations,
    // so a model repeating `grep ... 2>/dev/null` 100 times was never stopped)
    const bashCmd = String(input.command ?? "").replace(/\d*>&\d+|&>\s*\/dev\/null|\d*>\s*\/dev\/null/g, "");
    const mutating =
      event.toolName === "write" ||
      event.toolName === "edit" ||
      (event.toolName === "bash" && MUTATING_BASH.test(bashCmd));

    const prev = seen.get(key);
    const count = prev && prev.epoch === epoch ? prev.count + 1 : 1;
    seen.set(key, { epoch, count });

    if (count > REPEAT_LIMIT && !mutating) {
      return block(
        `loop-guard: you already made this exact ${event.toolName} call ${count - 1} times and nothing ` +
          `has changed since, so the result would be identical. Do NOT repeat it. If a search finds ` +
          `nothing, the thing you are looking for probably does not exist under that name: stop ` +
          `searching for it, use what you already found, or say it is unverified.`,
      );
    }

    blocksInARow = 0;
    if (mutating) epoch += 1;
    return undefined;
  });

  // web output cut to WEB_MAX characters, with where to read the rest: web_fetch's "Full text saved to" or web_search's
  // "Full results saved to" path when it gave one (it comes last, so the cut would drop it), else a file written here,
  // readable by this user only (the temporary folder is shared; "wx" never writes through a file or link someone left
  // under that name)
  const webCut = (all: string, callId: string) => {
    let saved = all.match(/(?:Full text|Full results) saved to: (\S+?)\]?\s*$/)?.[1];
    if (!saved) {
      try {
        saved = join(tmpdir(), `cos-web-${callId.replace(/[^\w-]/g, "")}-${process.pid}-${Date.now()}.md`);
        writeFileSync(saved, all, { mode: 0o600, flag: "wx" });
      } catch { saved = undefined; }
    }
    return all.slice(0, WEB_MAX) + `\n...[loop-guard: ${all.length - WEB_MAX} more characters cut to protect your context` +
      (saved ? `; the full text is in ${saved} (read it with offset and limit)` : "") + "]";
  };

  // --- cap any single tool result so one command cannot flood the 24K context ------------------
  const MAX_RESULT = 8000;
  pi.on("tool_result", async (event) => {
    // web search rate-limited: rest it, and say where to search instead of the error
    if (event.toolName === "web_search" && event.isError) {
      const error = textOf(event.content as Array<{ type: string; text?: string }>) + " " +
        String((event as { details?: { error?: unknown } }).details?.error ?? "");
      if (WEB_LIMITED.test(error)) {
        webRestUntil = Date.now() + WEB_REST_MS;
        return { content: [{ type: "text", text: localInstead() }] };
      }
    }
    // search guard: remember result titles / opened pages, and say what was really searched after a rewrite
    const pend = pending.get(event.toolCallId);
    pending.delete(event.toolCallId);
    let note = "";
    if (pend) {
      const txt = textOf(event.content as Array<{ type: string; text?: string }>);
      const failedCard = event.isError || /^lookup failed/.test(txt) || (event as { details?: { tier?: string } }).details?.tier === "ERROR";
      if (pend.entry) {
        if (failedCard) { // a failed search does not count and must not make its retry a "duplicate"
          const list = mem[event.toolName];
          const k = list ? list.indexOf(pend.entry) : -1;
          if (k >= 0) { list.splice(k, 1); searchesThisPrompt = Math.max(0, searchesThisPrompt - 1); }
        } else pend.entry.titles = resultTitles(txt);
      }
      if (pend.openKey && !failedCard && txt.trim() !== "(no output)") opened.set(pend.openKey, txt);
    }
    const rw = rewrites.get(event.toolCallId);
    if (rw) {
      rewrites.delete(event.toolCallId);
      note =
        `[search-guard: "${rw.original}" was already searched; searched "${rw.replacement}" instead. ` +
        `Earlier searches: ${rw.earlier.map((e) => `"${e}"`).join("; ")}]\n`;
    }
    if (event.toolName === "write" || event.toolName === "edit") callsSinceVerifyOk = -1; // new code: verify again
    if (event.toolName === "verify") {
      const out = ((event.content ?? []) as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
      if (/^(OK|PASS|VERIFIED|RAN: exit code 0)|verification is COMPLETE/m.test(out) && !/^FAIL/m.test(out)) callsSinceVerifyOk = 0;
    }
    let parts = (event.content ?? []) as Array<{ type: string; text?: string }>;
    if (note) parts = [{ type: "text", text: note }, ...parts]; // note first, then the cap below keeps the total bounded
    const total = parts.reduce((n, c) => n + (c.type === "text" ? (c.text ?? "").length : 0), 0);
    if (WEB_TOOLS.includes(event.toolName) && total > WEB_MAX) {
      const all = parts.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
      return { content: [{ type: "text", text: webCut(all, event.toolCallId) }] };
    }
    if (total <= MAX_RESULT) return note ? { content: parts as never } : undefined;
    const all = parts.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    const cut =
      all.slice(0, 5000) +
      `\n\n...[loop-guard: ${total - 6500} characters cut to protect your context; narrow the command with grep/head]...\n\n` +
      all.slice(-1500);
    return { content: [{ type: "text", text: cut }] };
  });
}

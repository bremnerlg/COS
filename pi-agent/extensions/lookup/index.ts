/**
 * lookup: Pi tools and commands for the accuracy-first library lookup (~/.local/share/cartridges/lookup).
 *  - tools:    lookup (checked answer with verbatim quotes, or NOT FOUND), lookup_open (read a cited source)
 *  - commands: /ask QUESTION  answer card straight from the pipeline, no model rewriting
 *              /find QUERY    ranked pages     /why  evidence trail of the last answer     /lookup [status|stop]
 *  - gate:     after a run that used lookup, numbers in the final reply must appear in a lookup card or the prompt;
 *              after a run that called no tool, a reply that lists sources no tool in the conversation returned is sent
 *              back once: to search, or to answer again without a source list (a small model cites "[1] Canada -
 *              Wikipedia" for a fact it answered from memory, and "[1] No search performed" after "thanks")
 *  - strictness (Options › Lookup & sources › Strictness): Off runs no gate; Low only the numbers one; Medium every gate
 *              above; Absolute certainty every gate and the claim check (lookup check: each claim of the reply
 *              searched on its own), whose verdicts go back in the same one continuation (claimIssues)
 * Installed as extensions/lookup/index.ts (a subdirectory, so cart-activate --undo leaves it alone).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { installedSources } from "./sources.ts";
import { get } from "../options/settings.ts";

const BIN = join(homedir(), ".local/share/cartridges/lookup/bin/lookup");
const INSTALLED = installedSources();
const SCOPES = ["all", ...INSTALLED.map(([k]) => k)];

type Out = { code: number; out: string; err: string };

/** Run lookup with args (input, when given, on its stdin), passing its "... " progress lines to onProgress. */
function run(args: string[], signal?: AbortSignal, onProgress?: (s: string) => void, input?: string): Promise<Out> {
  return new Promise((resolve) => {
    const p = spawn(BIN, args, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: { ...process.env, PYTHONUNBUFFERED: "1" } });
    if (input !== undefined) { p.stdin!.on("error", () => { /* lookup exited early: reported by its exit code */ }); p.stdin!.end(input); }
    let out = "", err = "", buf = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => {
      err += d; buf += d;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.startsWith("... ")) onProgress?.(line.slice(4));
      }
    });
    const stop = () => p.kill("SIGTERM");
    signal?.addEventListener("abort", stop, { once: true });
    p.on("close", (code) => { signal?.removeEventListener("abort", stop); resolve({ code: code ?? 1, out, err }); });
    p.on("error", (e) => resolve({ code: 1, out, err: String(e) }));
  });
}

const failed = (r: Out) => `lookup failed: ${(r.err.split("\n").filter((l) => l && !l.startsWith("... ")).pop() ?? `exit ${r.code}`).slice(0, 400)}`;

function card(r: Out): { text: string; tier: string } {
  try {
    const j = JSON.parse(r.out.trim().split("\n").pop() ?? "{}");
    return { text: j.text ?? failed(r), tier: j.tier ?? "ERROR" };
  } catch {
    return { text: failed(r), tier: "ERROR" };
  }
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? (content as Array<{ type?: string; text?: string }>).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n") : typeof content === "string" ? content : "";

// numbers that matter: three or more digits, or decimals; list markers and citation numbers are ignored
const numbers = (s: string) => [...new Set((s.replace(/\[\d+\]/g, " ").match(/\d[\d,]*\.?\d*/g) ?? []).map((x) => x.replace(/[,.]+$/, "")).filter((x) => x.replace(/\D/g, "").length >= 3 || x.includes(".")))];
const norm = (x: string) => x.replace(/,/g, "");
const COMMON = new Set(["the", "a", "an", "sources", "source", "answer", "wikipedia", "stack", "overflow", "exchange", "electronics", "books", "note", "notes",
  "confirmed", "single", "supported", "conflict", "found", "not", "it", "this", "these", "however", "also", "yes", "no", "in", "on", "according", "based"]);
// proper names (capitalised words that do not start a sentence or line) that appear in no lookup result
const names = (reply: string, seen: string) => {
  const low = seen.toLowerCase();
  const out = new Set<string>();
  for (const m of reply.replace(/\[[^\]]*\]|<[^>]*>|\*\*/g, " ").matchAll(/(?<![.!?:]\s|^|\n|\(|"|\*)\b([A-ZÀ-Þ][\p{L}'’-]{2,})/gmu)) {
    const w = m[1];
    if (COMMON.has(w.toLowerCase()) || low.includes(w.toLowerCase().slice(0, Math.max(4, w.length - 2)))) continue;
    out.add(w);
  }
  return [...out];
};

const SOURCE_LINE = /^\W*(?:sources?\W*)?\[\d+\][ \t]*(\S.*)$/gim;   // a line of a source list: "[1] Title - URL", "Sources: [1] ..."
const TITLE_WORDS = 3;                                    // words of a cited title that back it when a tool result holds them

const LOCATOR = /https?:\/\/[^\s)>\]]+|(?:~|\.{1,2})?\/[\w.~-]+(?:\/[\w.~-]+)+/;   // a URL or a file path

/** A claim as lookup check returns it. */
export type ClaimVerdict = { claim: string; verdict: string; support: Array<{ title: string; ref: string }>; against: Array<{ title: string; ref: string }> };

/**
 * What the claim check asks of the reply: single-source claims kept and marked, unsupported ones removed or corrected,
 * conflicts stated with both sources (confirmed claims need nothing).
 * @param claims lookup check's verdicts
 * @returns one line for each claim that needs something, empty when none does
 */
export function claimIssues(claims: ClaimVerdict[]): string[] {
  const src = (s: { title: string; ref: string }) => `${s.title} <${s.ref}>`;
  return claims.flatMap((c) => {
    if (c.verdict === "single source") return [`"${c.claim}" is in one source only (${c.support.map(src).join("; ") || "the conversation's results"}): keep it, marked "(single source: [n])" with that source.`];
    if (c.verdict === "unsupported") return [`"${c.claim}": no source states it. Remove it, or correct it from a source.`];
    if (c.verdict === "conflict") return [`"${c.claim}": the sources disagree (${[...c.support, ...c.against].map(src).join("; ")}). Say so and give what each states (lookup_open reads them).`];
    return [];
  });
}

/** the lines of REPLY's source list that nothing in SEEN backs (the tool results, and the system prompt, which names
 *  the files it was read from): a line is backed when SEEN holds its URL or file path or, when it has neither, the
 *  first words of its title */
export function unbackedSources(reply: string, seen: string[]): string[] {
  const text = seen.join("\n").toLowerCase();
  return [...reply.matchAll(SOURCE_LINE)].map((m) => m[1].trim()).filter((line) => {
    const at = line.match(LOCATOR)?.[0].replace(/[.,;:]+$/, "");
    if (at) return !text.includes(at.toLowerCase());
    const title = line.split(/\s+-\s+/)[0].replace(/[*_"“”]/g, "").trim().toLowerCase();
    return !title || !text.includes(title.split(/\s+/).slice(0, TITLE_WORDS).join(" "));
  });
}

export default function (pi: ExtensionAPI) {
  let prompt = "";
  let cards: string[] = [];
  let gated = false;

  pi.on("before_agent_start", async (event) => {
    if (event.messageType === "user") { prompt = event.prompt ?? ""; cards = []; gated = false; }
    return undefined;
  });
  // a prompt typed or dictated while COS answers joins the running run without a before_agent_start: the final check
  // must judge its answer against its own lookups, not the previous prompt's cards
  pi.on("message_start", async (event) => {
    const m = event.message as { role?: string; content?: unknown };
    if (m?.role === "user") { prompt = textOf(m.content); cards = []; gated = false; }
  });

  pi.registerTool({
    name: "lookup",
    label: "Library lookup",
    description:
      "Answer a factual or technical question from the offline library: English Wikipedia (Aug 2026), Stack Overflow, Electronics / " +
      "German / Spanish Stack Exchange, the user's books and the ESP-IDF v6.1 docs. Every answer is checked against the sources and " +
      "comes with verbatim quotes and numbered sources; if the sources do not state it, the result is NOT FOUND. Ask one " +
      "self-contained question per call (no pronouns that refer to the conversation). Takes 15-60 s." +
      " It suits factual questions: names, dates, numbers, definitions, how something works, how to do something in a language, library or tool (the [Checking] note says when to search)." +
      " Report lookup's answer with its [n] sources and their links. If lookup says NOT FOUND or THE SOURCES DISAGREE, say so plainly; never fill the gap from memory.",
    promptSnippet: "Checked answers with quotes from Wikipedia, Stack Overflow/Exchange and the user's books",
    parameters: Type.Object({
      question: Type.String({ description: "one self-contained question" }),
      scope: Type.Optional(StringEnum(SCOPES, { description: INSTALLED.map(([k, l]) => `${k} = ${l}`).join(", ") })),
      steps: Type.Optional(Type.Boolean({ description: "true for questions that need several facts combined (compare, compute, chains like 'the capital of the country where X was born')" })),
    }),
    async execute(_id, p, signal, onUpdate) {
      const args = [p.steps ? "research" : "ask", "--json", "--progress", ...(p.scope && p.scope !== "all" ? ["--scope", p.scope] : []), p.question];
      const r = await run(args, signal, (s) => onUpdate?.({ content: [{ type: "text", text: `lookup: ${s}` }], details: {} }));
      const c = card(r);
      if (c.tier !== "ERROR") cards.push(c.text); // a failure card is not evidence for the settle gate
      return { content: [{ type: "text", text: c.text }], details: { tier: c.tier } };
    },
  });

  pi.registerTool({
    name: "lookup_open",
    label: "Read a source",
    description: "Read a source that lookup cited, by its reference in angle brackets, e.g. wp:Lake_Baikal#12 or so:questions/605845#3. Returns about 4,000 characters from that point.",
    promptSnippet: "Read more of a source cited by lookup",
    parameters: Type.Object({ ref: Type.String({ description: "reference as printed by lookup, e.g. wp:Lake_Baikal#12" }) }),
    async execute(_id, p, signal) {
      const r = await run(["open", p.ref], signal);
      const text = r.code === 0 ? r.out.trim() : failed(r);
      if (r.code === 0) cards.push(text);
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerMessageRenderer("lookup-card", (message, { outputPad }, theme) => {
    const lines = textOf(message.content).split("\n");
    const head = lines[0] ?? "";
    const color = head.startsWith("NOT FOUND") ? "warning" : head.includes("DISAGREE") || head.includes("CONFLICT") ? "warning" : "success";
    const body = [theme.fg(color, head), ...lines.slice(1).map((l) => (/^(SOURCES|CODE|NOTE|THE SOURCES)/.test(l) ? theme.fg("accent", l) : l))].join("\n");
    const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
    box.addChild(new Text(body, 0, 0));
    return box;
  });

  const show = (content: string, details: Record<string, unknown> = {}) =>
    pi.sendMessage({ customType: "lookup-card", content, display: true, details }, { triggerTurn: false });

  pi.registerCommand("ask", {
    description: `Answer from the library with checked quotes, without the model rewriting it: /ask [steps:] [scope:${INSTALLED.map(([k]) => k).join("|") || "KEY"}] QUESTION (steps: combines several checked lookups, arithmetic done by code)`,
    handler: async (args, ctx) => {
      let q = (args ?? "").trim();
      let scope: string[] = [];
      const steps = /^steps:\s*/.test(q);
      if (steps) q = q.replace(/^steps:\s*/, "");
      const m = q.match(/^scope:([a-z,]+)\s+/);
      if (m) { scope = ["--scope", m[1]]; q = q.slice(m[0].length); }
      if (!q) { ctx.ui.notify("usage: /ask [steps:] QUESTION", "warning"); return; }
      ctx.ui.setStatus("lookup", steps ? "lookup: planning steps" : "lookup: starting");
      const r = await run([steps ? "research" : "ask", "--json", "--progress", ...scope, q], undefined, (s) => ctx.ui.setStatus("lookup", `lookup: ${s}`));
      ctx.ui.setStatus("lookup", undefined);
      const c = card(r);
      show(`Q: ${q}\n${c.text}`, { tier: c.tier });
    },
  });

  pi.registerCommand("find", {
    description: "Ranked pages from the library, no generated answer: /find QUERY",
    handler: async (args, ctx) => {
      const q = (args ?? "").trim();
      if (!q) { ctx.ui.notify("usage: /find QUERY", "warning"); return; }
      ctx.ui.setStatus("lookup", "lookup: searching");
      const r = await run(["find", "-n", "10", q]);
      ctx.ui.setStatus("lookup", undefined);
      show(r.code === 0 ? `FOUND for: ${q}\n${r.out.trim()}` : failed(r));
    },
  });

  pi.registerCommand("why", {
    description: "Show how the last lookup answer was reached (plan, pages, each source's verdict)",
    handler: async () => {
      const r = await run(["why", "--short"]);
      show(r.code === 0 ? r.out.trim() : failed(r));
    },
  });

  pi.registerCommand("lookup", {
    description: "Lookup services: /lookup status | stop",
    handler: async (args, ctx) => {
      const a = (args ?? "status").trim() || "status";
      const r = await run([a === "stop" ? "stop" : "status"]);
      ctx.ui.notify(r.out.trim() || failed(r), "info");
    },
  });

  // Final check: numbers the model states after a lookup must come from a card, a source it read, or the user's prompt.
  // the claim check of Absolute certainty: the reply's claims, each searched on its own ("" when it could not run)
  const claimCheck = async (reply: string, ctx: any): Promise<string[]> => {
    const status = (t: string | undefined) => { try { ctx.ui.setStatus("lookup", t); } catch { /* no UI */ } };
    status("lookup: checking the claims");
    const r = await run(["check", "--json", "--progress"], undefined, (s) => status(`lookup: ${s}`), JSON.stringify({ reply, evidence: cards }));
    status(undefined);
    try { return r.code === 0 ? claimIssues(JSON.parse(r.out).claims ?? []) : []; } catch { return []; }
  };

  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "completed" || gated) return undefined;
    const level = String(get("lookup.strictness") ?? "medium");
    if (level === "off") return undefined;                            // answers from what the model knows
    // the conversation as stored (Pi's settle context names it contextMessages)
    const msgs = ((event.context as { contextMessages?: unknown[] } | undefined)?.contextMessages ?? []) as Array<{ role?: string; content?: unknown }>;
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    const reply = textOf(last?.content);
    if (!reply) return undefined;
    /** One continuation with these issues, or none. */
    const settleWith = (found: string[]) => {
      if (!found.length) return undefined;
      gated = true;
      return {
        entries: [...(event.entries ?? []), {
          type: "custom_message" as const, customType: "lookup-gate", display: false,
          content: found.join(" ") + " Then restate your complete answer.",
        }],
        continue: true,
      };
    };
    /** The claim check's findings as one issue (none when every claim is confirmed or it could not run). */
    const checked = async () => { const c = await claimCheck(reply, ctx); return c.length ? [`The claim check found: ${c.join(" ")}`] : []; };
    if (cards.length === 0 && level !== "low") {
      const isResult = (m: { role?: string }) => m.role === "toolResult" || m.role === "tool";
      const run = msgs.slice(msgs.map((m) => m.role).lastIndexOf("user") + 1);   // this prompt's run
      if (run.some(isResult)) return level === "absolute" ? settleWith(await checked()) : undefined;
      let system = "";
      try { system = (ctx as { getSystemPrompt: () => string }).getSystemPrompt(); } catch { /* no prompt: the results alone */ }
      const made = unbackedSources(reply, [system, ...msgs.filter(isResult).map((m) => textOf(m.content))]);
      if (!made.length) return level === "absolute" ? settleWith(await checked()) : undefined;
      gated = true;
      return {
        entries: [...(event.entries ?? []), {
          type: "custom_message", customType: "lookup-gate", display: false,
          content: `Your reply lists sources no search returned ("${made[0].slice(0, 80)}"): nothing was searched for this ` +
            "message. If it needs facts, look them up now (lookup, or web_search when it is in your tools) and answer " +
            "from what the search returns, with its sources. If it needs none (small talk, arithmetic), reply again " +
            "without a source list.",
        }],
        continue: true,
      };
    }
    const seen = norm(cards.join("\n") + "\n" + prompt);
    const extra = numbers(reply).filter((x) => !seen.includes(norm(x)));
    const answered = cards.some((c) => /^(ANSWER|Q: .*\nANSWER)/m.test(c));
    const cited = /\[\d+\]|Wikipedia: \S|PDF p\.\d|<\w+:[^>]+>|(Stack Overflow|SE) \d+/.test(reply);
    const unknown = level === "low" ? [] : names(reply, cards.join("\n") + "\n" + prompt);
    const issues: string[] = [];
    if (cards.length && extra.length) issues.push(`These numbers in your answer do not appear in the lookup results: ${extra.slice(0, 6).join(", ")}. Correct them from the lookup cards, remove them, or mark them as unverified.`);
    if (cards.length && unknown.length) issues.push(`These names in your answer do not appear in the lookup results: ${unknown.slice(0, 6).join(", ")}. Remove them or mark them as not verified.`);
    if (level !== "low" && answered && !cited) issues.push("Your answer does not say where the facts come from. Add the sources exactly as the lookup cards list them (for example: [1] Wikipedia: Lake Baikal, infobox).");
    if (level === "absolute") issues.push(...await checked());
    return settleWith(issues);
  });
}

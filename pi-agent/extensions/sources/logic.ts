/**
 * sources logic: the information sources COS may use, each on or off, and wire(), which registers /source and
 * offers the Sources page of Options (Options › Lookup & sources › Sources, and the "Sources n/m" chip on the bar). It is tested with a fake Pi, a temporary settings file and a made-up list of installed sources.
 *
 * A source is one of the lookup sources this machine has (a Kiwix archive, a Stack Exchange site, the books:
 * lookup/sources.ts) or a tool that reaches outside the conversation: web_search, web_fetch, and kb_search with
 * kb_page (the library of notes, books and documentation). Groups name several at once: wikipedia (every Wikipedia
 * archive), stackexchange, devdocs, libretexts, web (both web tools) and lookup (every lookup source). A source is
 * named by its key (so, wikt), its label (Electronics SE, Wiktionary) or its group, case, spaces and punctuation
 * ignored.
 *
 * What is off is kept in SOURCES_FILE ({"off": [lookup keys and tool names]}), which the lookup engine reads too
 * (cartridges/lookup/lk/conf.py switched_off): a lookup source turned off is never searched, whichever command asks.
 * A tool turned off is taken out of the tools the model is given, at each session's start and at once when it
 * changes, and a call to it is refused; with every lookup source off, the lookup tools are taken out as well.
 *
 *   /source                      the Sources page of Options
 *   /source list                 every source and whether it is on
 *   /source disable NAME...      turn sources off (off works too); /source enable NAME... turns them on (on)
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Page, Row } from "../options/menu.ts";
import { OPEN_EVENT, PAGE_EVENT } from "../options/panel.ts";

export const SOURCES_FILE = process.env.COS_SOURCES_FILE || join(homedir(), ".config/cos/sources.json");
export const TOOLS = [                                                 // [name, label, its tools] of each tool source
  ["websearch", "Web search", ["web_search"]],
  ["webfetch", "Web fetch (reading a web page)", ["web_fetch"]],
  ["library", "Library (notes, books and documentation)", ["kb_search", "kb_page"]],
] as const;
const LOOKUP_TOOLS = ["lookup", "lookup_open"];                        // taken out when every lookup source is off
// groups of lookup sources: [name, label, whether an installed source [key, label, kind] belongs to it]
const GROUPS: Array<[string, string, (s: [string, string, string]) => boolean]> = [
  ["wikipedia", "Wikipedia", ([, l]) => l.startsWith("Wikipedia")],
  ["stackexchange", "Stack Exchange", ([, , k]) => k === "se"],
  ["devdocs", "DevDocs", ([, l]) => l.startsWith("DevDocs")],
  ["libretexts", "LibreTexts", ([, l]) => l.startsWith("LibreTexts")],
];
/** The Sources page's words. */
export const WORDS = {
  title: "Sources", one: "One source at a time", oneHelp: "Each downloaded archive and site on its own.",
  rowHelp: "Enter turns it on or off (partly on counts as on) · applies from the next prompt",
  chip: (on: number, all: number) => `Sources ${on}/${all}`,
};
/** The page's id in Options (the lookup.sources setting opens it). */
export const PAGE_ID = "lookup.sources";
export const SUBCOMMANDS = ["list", "disable", "enable"];
export const USAGE = "/source [list | disable NAME... | enable NAME...]: turn information sources off and on " +
  "(NAME: a source such as wikipedia, stackexchange, webfetch, websearch, library, so or Wiktionary). " +
  "/source alone opens the Sources page of Options.";

/** A source as the person names it: its name, label, lookup keys and tools. */
export type Source = { name: string; label: string; keys: string[]; tools: string[] };

/** A name with case, spaces and punctuation left out, so "Stack Exchange" and "stackexchange" are the same. */
export function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Every source that can be turned off here: the groups with an installed member, each installed lookup source, the
 *  tool sources whose tools exist (toolNames) and lookup itself (every lookup source at once). Groups first. */
export function catalog(installed: [string, string, string][], toolNames: Set<string>): Source[] {
  const groups = GROUPS.map(([name, label, has]) => ({ name, label, keys: installed.filter(has).map(([k]) => k), tools: [] as string[] }))
    .filter((g) => g.keys.length);
  const tools = TOOLS.filter(([, , t]) => t.some((n) => toolNames.has(n)))
    .map(([name, label, t]) => ({ name, label, keys: [] as string[], tools: t.filter((n) => toolNames.has(n)) }));
  const web = tools.filter((t) => t.name.startsWith("web")).flatMap((t) => t.tools);
  const one = installed.map(([k, l]) => ({ name: k, label: l, keys: [k], tools: [] as string[] }));
  const all = installed.length ? [{ name: "lookup", label: "Lookup (every downloaded source)", keys: installed.map(([k]) => k), tools: [] as string[] }] : [];
  return [...groups, ...all, ...tools, ...(web.length > 1 ? [{ name: "web", label: "The web (search and fetch)", keys: [], tools: web }] : []), ...one];
}

/** The source a word names: a group's or source's name, or a label (the part before a bracket is enough), or null. */
export function resolve(word: string, sources: Source[]): Source | null {
  const w = norm(word);
  if (!w) return null;
  return sources.find((s) => norm(s.name) === w) ?? sources.find((s) => norm(s.label) === w)
    ?? sources.find((s) => norm(s.label.replace(/\s*\(.*$/, "")) === w) ?? null;
}

/** The lookup keys and tool names turned off, from SOURCES_FILE (none when it is missing or cannot be read). */
export function readOff(file = SOURCES_FILE): Set<string> {
  try {
    const off = (JSON.parse(readFileSync(file, "utf8")) as { off?: unknown }).off;
    return new Set(Array.isArray(off) ? off.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/** Save the keys and tools turned off to SOURCES_FILE at once (written beside it, then renamed). */
export function writeOff(off: Set<string>, file = SOURCES_FILE): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ off: [...off].sort() }, null, 1) + "\n");
  renameSync(`${file}.tmp`, file);
}

/** "on", "off" or "partly on" for a source, from what is off. */
export function state(s: Source, off: Set<string>): "on" | "off" | "partly on" {
  const all = [...s.keys, ...s.tools];
  const n = all.filter((x) => off.has(x)).length;
  return n === 0 ? "on" : n === all.length ? "off" : "partly on";
}

/** What is off after turning the sources on (on true) or off. */
export function turned(off: Set<string>, sources: Source[], on: boolean): Set<string> {
  const out = new Set(off);
  for (const s of sources) for (const x of [...s.keys, ...s.tools]) { if (on) out.delete(x); else out.add(x); }
  return out;
}

/** /source list's text: each source with its state, groups and tools first, then every single lookup source. */
export function listText(sources: Source[], off: Set<string>): string {
  const line = (s: Source) => `  ${s.name.padEnd(14)} ${state(s, off).padEnd(9)} ${s.label}`;
  const one = sources.filter((s) => s.keys.length === 1 && !s.tools.length && s.name === s.keys[0]);
  const rest = sources.filter((s) => !one.includes(s));
  return ["Sources (/source disable NAME turns one off, /source enable NAME turns it on):", ...rest.map(line),
    ...(one.length ? ["Single lookup sources:", ...one.map(line)] : [])].join("\n");
}

/** The tools the model should be given: the active ones without the tools turned off, and without the lookup tools
 *  when every lookup source is off; the ones turned back on are added again when they exist (all). */
export function activeTools(active: string[], all: Set<string>, off: Set<string>, installedKeys: string[]): string[] {
  const offTools = new Set(TOOLS.flatMap(([, , t]) => t).filter((t) => off.has(t)));
  if (installedKeys.length && installedKeys.every((k) => off.has(k))) for (const t of LOOKUP_TOOLS) offTools.add(t);
  const back = [...TOOLS.flatMap(([, , t]) => t), ...LOOKUP_TOOLS].filter((t) => all.has(t) && !offTools.has(t) && !active.includes(t));
  return [...active.filter((t) => !offTools.has(t)), ...back];
}

/** The Pi API this extension uses. */
type Pi = {
  on(event: string, handler: (e: any, ctx: any) => unknown): void;
  registerCommand(name: string, spec: { description: string; getArgumentCompletions?: (prefix: string) => unknown; handler: (args: string, ctx: any) => Promise<void> }): void;
  getActiveTools(): string[];
  getAllTools(): Array<{ name: string }>;
  setActiveTools(names: string[]): void;
  events?: { emit(channel: string, data: unknown): void };
};

/** Register /source, the Sources page of Options, the tool list at each session's start and the refusal of a tool
 *  turned off. installed
 *  gives the lookup sources this machine has; file is where what is off is kept. */
export function wire(pi: Pi, installed: () => [string, string, string][], file = SOURCES_FILE): void {
  const toolNames = () => new Set((pi.getAllTools?.() ?? []).map((t) => t.name));
  const sources = () => catalog(installed(), toolNames());
  // the tools the model is given, once the tools turned off are out (and the ones turned on are back)
  const apply = () => {
    const off = readOff(file);
    const want = activeTools(pi.getActiveTools(), toolNames(), off, installed().map(([k]) => k));
    if (want.join("\n") !== pi.getActiveTools().join("\n")) pi.setActiveTools(want);
  };
  const change = (names: string[], on: boolean, ctx: any) => {
    const all = sources();
    const found = names.map((n) => [n, resolve(n, all)] as const);
    const unknown = found.filter(([, s]) => !s).map(([n]) => n);
    if (unknown.length) { ctx.ui.notify(`No source called ${unknown.join(", ")}. ${USAGE}`, "warning"); return; }
    const picked = found.map(([, s]) => s!);
    writeOff(turned(readOff(file), picked, on), file);
    apply();
    const off = readOff(file);
    ctx.ui.notify(picked.map((s) => `${s.label}: ${state(s, off)}`).join("\n") +
      (on ? "" : `\nCOS will not use ${picked.length > 1 ? "them" : "it"} from your next question (/source enable turns ${picked.length > 1 ? "them" : "it"} back on).`), "info");
  };
  const single = (x: Source) => x.keys.length === 1 && !x.tools.length && x.name === x.keys[0];
  // a row per source: Enter (or Space) turns it on or off, partly on counting as on
  const rowOf = (x: Source): Row => {
    const now = state(x, readOff(file));
    return {
      id: `source:${x.name}`, label: x.label, value: now, changed: now !== "on", help: WORDS.rowHelp, keywords: x.name,
      cycle: () => { const off = readOff(file); writeOff(turned(off, [x], state(x, off) === "off"), file); apply(); },
    };
  };
  const page = (): Page => ({
    id: PAGE_ID,
    title: WORDS.title,
    rows: () => {
      const all = sources();
      const rows = all.filter((x) => !single(x)).map(rowOf);
      if (all.some(single)) {
        rows.push({ id: "source:one", label: WORDS.one, help: WORDS.oneHelp,
          open: () => ({ id: `${PAGE_ID}.one`, title: WORDS.one, rows: () => sources().filter(single).map(rowOf) }) });
      }
      return rows;
    },
    searchRows: () => sources().map(rowOf),
  });
  // the chip: how many of the sources (groups, tools and single ones not in a group) are on
  const chip = () => {
    const off = readOff(file);
    const all = sources().filter((x) => !single(x));
    return WORDS.chip(all.filter((x) => state(x, off) !== "off").length, all.length);
  };

  pi.on("session_start", async () => {
    apply();
    pi.events?.emit(PAGE_EVENT, { id: PAGE_ID, page, chip, value: () => chip().replace(/^\S+ /, "") + " on" });
  });
  pi.on("tool_call", async (event: { toolName: string }) => {
    const off = readOff(file);
    const tool = TOOLS.find(([, , t]) => (t as readonly string[]).includes(event.toolName));
    if (tool && off.has(event.toolName)) {
      return { block: true, reason: `${tool[1]} is turned off (the person turned it off with /source). Answer without it.` };
    }
    return undefined;
  });
  pi.registerCommand("source", {
    description: "Turn information sources off and on: /source disable wikipedia, /source enable webfetch, /source list",
    getArgumentCompletions: (prefix: string) => {
      const [sub, ...rest] = prefix.split(/\s+/);
      if (!rest.length) return SUBCOMMANDS.filter((s) => s.startsWith(sub)).map((s) => ({ value: s, label: s }));
      const last = rest[rest.length - 1].toLowerCase();
      return sources().filter((s) => s.name.startsWith(last))
        .map((s) => ({ value: [sub, ...rest.slice(0, -1), s.name].join(" "), label: `${s.name}  ${s.label}` }));
    },
    handler: async (args, ctx) => {
      const [sub = "", ...names] = args.trim().split(/\s+/).filter(Boolean);
      const verb = sub.toLowerCase();
      if (!verb) { pi.events?.emit(OPEN_EVENT, { id: PAGE_ID, ctx }); return; }
      if (verb === "list") { ctx.ui.notify(listText(sources(), readOff(file)), "info"); return; }
      if (!names.length || !["disable", "off", "enable", "on"].includes(verb)) { ctx.ui.notify(USAGE, "warning"); return; }
      change(names, verb === "enable" || verb === "on", ctx);
    },
  });
}

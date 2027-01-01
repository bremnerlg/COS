// Tests for pi-agent/extensions/sources: naming sources (groups, keys, labels), the settings file the lookup engine
// reads too, the model's tools without the ones turned off, the refusal of a tool turned off, /source and its
// completions, and the Sources page it offers to Options (with its bar chip). A fake Pi and a temporary file.
// Run: node --test tests/sources_extension.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const logic = await import("../pi-agent/extensions/sources/logic.ts");
const INSTALLED: [string, string, string][] = [["wp", "Wikipedia", "wp"], ["wmed", "Wikipedia: medicine (WikiMed)", "wp"],
  ["wikt", "Wiktionary", "wp"], ["so", "Stack Overflow", "se"], ["ee", "Electronics SE", "se"], ["ddpy", "DevDocs: Python", "wp"],
  ["bk", "Books", "bk"]];
const TOOL_NAMES = ["read", "bash", "lookup", "lookup_open", "web_search", "web_fetch", "kb_search", "kb_page"];

/** A fake Pi: its events, commands and tools; choose() answers each menu, notes collects what was shown. */
function fakePi(choose: (title: string, options: string[]) => string | undefined = () => undefined) {
  const handlers = new Map<string, (e: any, ctx: any) => any>();
  const commands = new Map<string, any>();
  let active = [...TOOL_NAMES];
  const notes: string[] = [];
  const menus: Array<[string, string[]]> = [];
  const emitted: Array<[string, any]> = [];
  const pi = {
    on: (e: string, h: (e: any, ctx: any) => any) => { handlers.set(e, h); },
    events: { emit: (channel: string, data: any) => { emitted.push([channel, data]); } },
    registerCommand: (n: string, spec: any) => { commands.set(n, spec); },
    getActiveTools: () => active,
    getAllTools: () => TOOL_NAMES.map((name) => ({ name })),
    setActiveTools: (names: string[]) => { active = names; },
  };
  const ctx = { ui: { notify: (m: string) => notes.push(m),
    select: async (title: string, options: string[]) => { menus.push([title, options]); return choose(title, options); } } };
  const run = (name: string, args = "") => commands.get(name).handler(args, ctx);
  return { pi, handlers, commands, notes, menus, run, emitted, active: () => active };
}

test("a source is named by its group, key or label, with case, spaces and punctuation ignored", () => {
  const all = logic.catalog(INSTALLED, new Set(TOOL_NAMES));
  const names = (w: string) => logic.resolve(w, all)?.name;
  assert.equal(names("Wikipedia"), "wikipedia");
  assert.deepEqual(logic.resolve("wikipedia", all)!.keys, ["wp", "wmed"]);
  assert.equal(names("StackExchange"), "stackexchange");
  assert.equal(names("Stack Exchange"), "stackexchange");
  assert.equal(names("Webfetch"), "webfetch");
  assert.equal(names("web_search"), "websearch");
  assert.equal(names("so"), "so");
  assert.equal(names("Electronics SE"), "ee");
  assert.equal(logic.resolve("WikiMed", all), null);
  assert.equal(names("Wikipedia: medicine"), "wmed");                     // the label before its bracket
  assert.equal(logic.resolve("nosuch", all), null);
  assert.deepEqual(logic.resolve("library", all)!.tools, ["kb_search", "kb_page"]);
  assert.deepEqual(logic.resolve("web", all)!.tools, ["web_search", "web_fetch"]);
  assert.equal(logic.resolve("libretexts", all), null);                   // no LibreTexts installed: no such group
  assert.equal(logic.catalog(INSTALLED, new Set(["read"])).some((s) => s.name === "webfetch"), false);
});

test("/source disable and enable write the file the lookup engine reads, and the model loses and regains the tool", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "sources-")), "cos", "sources.json");
  const f = fakePi();
  logic.wire(f.pi, () => INSTALLED, file);
  await f.run("source", "disable Wikipedia Webfetch");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { off: ["web_fetch", "wmed", "wp"] });
  assert.equal(f.active().includes("web_fetch"), false);
  assert.match(f.notes[0], /^Wikipedia: off\nWeb fetch \(reading a web page\): off\nCOS will not use them from your next question/);
  await f.run("source", "enable webfetch");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { off: ["wmed", "wp"] });
  assert.equal(f.active().includes("web_fetch"), true);
  await f.run("source", "disable nosuch");
  assert.match(f.notes.at(-1)!, /^No source called nosuch\. \/source \[list/);
  await f.run("source", "enable wmed");
  await f.run("source", "list");
  assert.match(f.notes.at(-1)!, /\n  wikipedia +partly on +Wikipedia\n/);
  assert.match(f.notes.at(-1)!, /\nSingle lookup sources:\n  wp +off +Wikipedia\n  wmed +on /);
});

test("a tool turned off is refused when called, and every lookup source off takes out the lookup tools", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "sources-")), "sources.json");
  logic.writeOff(new Set(["web_search", ...INSTALLED.map(([k]) => k)]), file);
  const f = fakePi();
  logic.wire(f.pi, () => INSTALLED, file);
  await f.handlers.get("session_start")!({}, {});
  assert.deepEqual(f.active(), ["read", "bash", "web_fetch", "kb_search", "kb_page"]);
  const r = await f.handlers.get("tool_call")!({ toolName: "web_search" }, {});
  assert.equal(r.block, true);
  assert.match(r.reason, /^Web search is turned off/);
  assert.equal(await f.handlers.get("tool_call")!({ toolName: "web_fetch" }, {}), undefined);
  await f.run("source", "enable lookup");
  assert.deepEqual(f.active(), ["read", "bash", "web_fetch", "kb_search", "kb_page", "lookup", "lookup_open"]);
});

test("the Sources page: Enter turns a source off or on, One source lists each archive, and the chip counts them", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "sources-")), "sources.json");
  const f = fakePi();
  logic.wire(f.pi, () => INSTALLED, file);
  await f.handlers.get("session_start")!({}, {});
  const [channel, offer] = f.emitted.find(([c]) => c === "cos:options-page")!;
  assert.equal(channel, "cos:options-page");
  assert.equal(offer.id, "lookup.sources");
  const page = offer.page({});
  const rows = page.rows();
  assert.deepEqual(rows.map((r: any) => r.label), ["Wikipedia", "Stack Exchange", "DevDocs", "Lookup (every downloaded source)",
    "Web search", "Web fetch (reading a web page)", "Library (notes, books and documentation)", "The web (search and fetch)",
    "One source at a time"]);
  assert.equal(offer.chip(), "Sources 8/8");
  assert.equal(offer.value(), "8/8 on");
  const row = (label: string, list = page.rows()) => list.find((r: any) => r.label === label);
  row("Stack Exchange").cycle(1);
  assert.equal(row("Stack Exchange").value, "off");
  assert.equal(row("Stack Exchange").changed, true);
  row("Stack Exchange").cycle(1);
  row("Web search").cycle(1);
  const one = row("One source at a time").open();
  row("Books", one.rows()).cycle(1);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { off: ["bk", "web_search"] });   // Stack Exchange off, then on
  assert.equal(row("Lookup (every downloaded source)").value, "partly on");
  assert.equal(f.active().includes("web_search"), false);
  assert.equal(offer.chip(), "Sources 7/8");
  assert.ok(page.searchRows().some((r: any) => r.label === "Books"));       // search finds single sources from the page
  await f.run("source", "");                                              // /source alone asks Options for the page
  assert.deepEqual(f.emitted.at(-1)![1].id, "lookup.sources");
  assert.equal(f.emitted.at(-1)![0], "cos:options-open");
});

test("/source completes its subcommands, then source names after them", () => {
  const f = fakePi();
  logic.wire(f.pi, () => INSTALLED, join(mkdtempSync(join(tmpdir(), "sources-")), "sources.json"));
  const complete = f.commands.get("source").getArgumentCompletions;
  assert.deepEqual(complete("di").map((c: any) => c.value), ["disable"]);
  assert.deepEqual(complete("disable web").map((c: any) => c.value), ["disable websearch", "disable webfetch", "disable web"]);
  assert.deepEqual(complete("enable wikipedia w").map((c: any) => c.value).slice(0, 2), ["enable wikipedia wikipedia", "enable wikipedia websearch"]);
});

test("a settings file that cannot be read turns nothing off", () => {
  const d = mkdtempSync(join(tmpdir(), "sources-"));
  assert.deepEqual([...logic.readOff(join(d, "missing.json"))], []);
  assert.equal(logic.state({ name: "x", label: "X", keys: ["a", "b"], tools: [] }, new Set(["a"])), "partly on");
});

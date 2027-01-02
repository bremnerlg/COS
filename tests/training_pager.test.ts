// Tests for pi-agent/extensions/training/pager.ts, the review's scrolling dialog, with Pi's own pi-tui (its key
// bindings, wrapping and widths) and a fake terminal: a proposal longer than the screen keeps its question and choices
// on screen, the keys and the wheel move the text, and the choice is returned. The last test runs the real extension
// (index.ts, as Pi loads it) through /train synthesize with a scripted cos-train.
// Run: node --test tests/training_pager.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const piModules = join(homedir(), ".local/share/cos/pi/node_modules/@earendil-works/pi-coding-agent/node_modules");
const skip = existsSync(join(piModules, "@earendil-works/pi-tui")) ? false : "COS's Pi is not installed (needs its pi-tui)";
const dir = mkdtempSync(join(tmpdir(), "training-pager-"));
/** One example, as a proposal cos-train wrote holds it. */
const EXAMPLE = { prompt: "What is 5 V across 1 kΩ?", context: [], chosen: "5 mA", rejected: "" };
const ext = join(dir, "extensions");
cpSync(join(repo, "pi-agent/extensions"), ext, { recursive: true });
if (!skip) symlinkSync(piModules, join(ext, "node_modules"));
process.env.HOME = dir;                                             // the extension's cos-train and training folder
process.env.COS_TRAIN_HOME = join(dir, "training");
mkdirSync(join(dir, ".local/bin"), { recursive: true });
writeFileSync(join(dir, ".local/bin/cos-train"), "#!/bin/sh\n");
after(() => rmSync(dir, { recursive: true, force: true }));

const tuiLib: any = skip ? {} : await import(join(piModules, "@earendil-works/pi-tui/dist/index.js"));
const pager: any = skip ? {} : await import(join(ext, "training/pager.ts"));

/** Keys as a terminal sends them. */
const KEY = { up: "\x1b[A", down: "\x1b[B", pageDown: "\x1b[6~", pageUp: "\x1b[5~", home: "\x1b[H", end: "\x1b[F",
  shiftDown: "\x1b[1;2B", enter: "\r", escape: "\x1b" };
const WIDTH = 60;
const ROWS = 24;
const OPTIONS = ["Keep them", "Correct it", "Skip for now", "Discard", "Stop reviewing"];
const LONG = Array.from({ length: 80 }, (_, i) => `row ${i + 1} of the proposal`).join("\n");
/** A theme that adds no colour, so the lines read as plain text. */
const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

/** The dialog on a fake terminal ROWS high, with Pi's default key bindings; records redraws and the choice. */
function open(text: string, rows = ROWS) {
  const state = { renders: 0, choices: [] as (string | undefined)[] };
  const tui = { terminal: { rows }, requestRender: () => { state.renders += 1; } };
  const keys = new tuiLib.KeybindingsManager(tuiLib.TUI_KEYBINDINGS);
  const view = pager.pagerView({ text, question: "Keep these examples?", options: OPTIONS }, tui, plain, keys, (c: any) => state.choices.push(c));
  const screen = () => view.render(WIDTH).map((l: string) => l.replaceAll(tuiLib.CURSOR_MARKER, ""));
  return { view, state, screen };
}
/** The rows of the proposal a drawing shows, by number. */
const rowsShown = (lines: string[]) => lines.map((l) => /row (\d+) of/.exec(l)?.[1]).filter(Boolean).map(Number);

test("a proposal longer than the screen fits it, with the question and every choice under the text", { skip }, () => {
  const { screen } = open(LONG);
  const lines = screen();
  assert.ok(lines.length <= ROWS - pager.SCREEN_RESERVE, `${lines.length} lines on a ${ROWS}-row terminal`);
  for (const l of lines) assert.ok(tuiLib.visibleWidth(l) <= WIDTH, `wider than ${WIDTH}: ${l}`);
  const shown = rowsShown(lines);
  assert.equal(shown[0], 1);
  assert.ok(shown.length >= pager.MIN_TEXT_ROWS);
  assert.ok(lines.some((l: string) => l.includes(`lines 1-${shown.length} of 80 · more below`)));
  const q = lines.findIndex((l: string) => l.includes("Keep these examples?"));
  assert.ok(q > lines.findIndex((l: string) => l.includes(`row ${shown.at(-1)} of`)));
  assert.deepEqual(OPTIONS.map((o) => lines.findIndex((l: string) => l.includes(o)) > q), OPTIONS.map(() => true));
  assert.ok(lines.some((l: string) => l.includes("→ Keep them")));
});

/** A theme that writes each colour as a tag, so a test can tell which colour a row is in. */
const tagged = { fg: (c: string, t: string) => `<${c}>${t}</${c}>`, bold: (t: string) => `*${t}*` };
const ANSWER = (what: string) => Array.from({ length: 12 }, (_, i) => `${what} line ${i + 1}.`).join("\n");
/** A proposal's labelled parts (ct/synth.py blocks) with two examples, each a pair. */
const BLOCKS = [
  { kind: "heading", label: "", body: "What I understood (pr-1, from fb-1):" },
  { kind: "understanding", label: "", body: "They want the command first." },
  { kind: "correction", label: "With your correction:", body: "name the flag" },
  { kind: "summary", label: "", body: "2 of the 2 examples asked for:" },
  ...[1, 2].flatMap((i) => [
    { kind: "question", label: `${i}.`, body: `Question ${i}?`, index: i, of: 2 },
    { kind: "chosen", label: "Answer:", body: ANSWER(`new ${i}`) },
    { kind: "original", label: "Original answer:", body: ANSWER(`old ${i}`) },
  ]),
];

test("a proposal's parts: the answer COS learns behind the diff-added bar, the original behind the diff-removed bar", { skip }, () => {
  const { rows, anchors } = pager.drawBlocks(BLOCKS, WIDTH, tagged);
  const row = (text: string) => rows.find((r: string) => r.includes(text))!;
  assert.match(row("new 1 line 1."), /^<toolDiffAdded>▌ <\/toolDiffAdded><text>new 1 line 1\.<\/text>$/);
  assert.match(row("old 1 line 1."), /^<toolDiffRemoved>▌ <\/toolDiffRemoved><muted>old 1 line 1\.<\/muted>$/);
  assert.match(row("New answer"), /^<toolDiffAdded>\*▌ New answer\*<\/toolDiffAdded><dim>/);
  assert.match(row("Original"), /^<toolDiffRemoved>\*▌ Original\*<\/toolDiffRemoved><dim>/);
  const words = pager.drawBlocks(BLOCKS, WIDTH, plain).rows;                   // what the headers say, without colour tags
  assert.ok(words.includes(`▌ New answer · what COS learns to say · ${ANSWER("new 1").length} characters`));
  assert.ok(words.includes(`▌ Original · what it replaces · ${ANSWER("old 1").length} characters`));
  assert.ok(words.includes("▌ the answer COS learns to give   ▌ the original it replaces"));          // the legend
  assert.match(row("name the flag"), /^<warning>✎ Your correction: name the flag<\/warning>$/);
  assert.deepEqual(anchors.map((a: number) => rows[a].includes(`Example ${anchors.indexOf(a) + 1} of 2`)), [true, true]);
  for (const r of pager.drawBlocks(BLOCKS, 24, plain).rows) assert.ok(tuiLib.visibleWidth(r) <= 24, `wider than 24: ${r}`);
});

test("Tab and Shift+Tab jump between examples, and the position line names the example in view", { skip }, () => {
  const state = { choices: [] as (string | undefined)[] };
  const tui = { terminal: { rows: ROWS }, requestRender: () => {} };
  const view = pager.pagerView({ text: "plain", blocks: BLOCKS, question: "Keep these examples?", options: OPTIONS }, tui, plain,
    new tuiLib.KeybindingsManager(tuiLib.TUI_KEYBINDINGS), (c: any) => state.choices.push(c));
  const screen = () => view.render(WIDTH).map((l: string) => l.replaceAll(tuiLib.CURSOR_MARKER, ""));
  assert.ok(!screen().some((l: string) => l.includes("plain")));            // the parts are drawn, not the plain text
  assert.ok(screen().some((l: string) => l.includes("tab/shift+tab example")));
  view.handleInput("\t");
  assert.match(screen()[1], /── Example 1 of 2 ─/);                          // the rule at the top of the window
  assert.ok(screen().some((l: string) => /^ Example 1 of 2 · lines \d+-\d+ of \d+ · more below$/.test(l)));
  view.handleInput("\t");
  assert.ok(screen().some((l: string) => /── Example 2 of 2 ─/.test(l)));     // near the end: as far up as the text allows
  assert.ok(screen().some((l: string) => /^ Example 2 of 2 · /.test(l)));    // and named, though its rule is not at the top
  const last = screen().join("\n");
  view.handleInput("\t");                                                    // no example after the last: nothing moves
  assert.equal(screen().join("\n"), last);
  view.handleInput("\x1b[Z");                                                // Shift+Tab
  assert.match(screen()[1], /── Example 1 of 2 ─/);
  view.handleInput("\x1b[Z");
  assert.match(screen()[1], /What I understood/);                             // back to the start
  assert.deepEqual(state.choices, []);
});

test("the Emacs and Vim keys move the text and stop in every key mode", { skip }, () => {
  const { view, state, screen } = open(LONG);
  screen();                                                                  // drawn once: the window's height is known
  view.handleInput("\x16");                                                  // Ctrl+V: a window down
  const paged = rowsShown(screen())[0];
  assert.ok(paged > 1);
  view.handleInput("\x1bv");                                                 // Alt+V: back up
  assert.equal(rowsShown(screen())[0], 1);
  view.handleInput("\x04");                                                  // Ctrl+D: half a window
  const half = rowsShown(screen())[0];
  assert.ok(half > 1 && half < paged);
  view.handleInput("\x15");                                                  // Ctrl+U
  assert.equal(rowsShown(screen())[0], 1);
  view.handleInput("G");
  assert.equal(rowsShown(screen()).at(-1), 80);
  view.handleInput("g");
  assert.equal(rowsShown(screen())[0], 1);
  view.handleInput("q");
  view.handleInput("\x07");                                                  // Ctrl+G after the dialog closed: ignored
  assert.deepEqual(state.choices, [undefined]);
});

test("PgDn, Shift+Down, End, Home, PgUp and the wheel move the text, within its start and end", { skip }, () => {
  const { view, state, screen } = open(LONG);
  const page = rowsShown(screen()).length;
  view.handleInput(KEY.pageDown);
  assert.equal(rowsShown(screen())[0], page);                       // a window less one row: the last row stays in view
  view.handleInput(KEY.shiftDown);
  assert.equal(rowsShown(screen())[0], page + 1);
  view.handleInput(KEY.end);
  let lines = screen();
  assert.equal(rowsShown(lines).at(-1), 80);
  assert.ok(lines.some((l: string) => l.includes(`lines ${81 - page}-80 of 80`) && !l.includes("more below")));
  view.handleInput(KEY.pageDown);                                   // nothing past the end
  assert.equal(rowsShown(screen()).at(-1), 80);
  view.handleInput(KEY.home);
  assert.equal(rowsShown(screen())[0], 1);
  view.handleInput(KEY.pageUp);                                     // nothing before the start
  assert.equal(rowsShown(screen())[0], 1);
  assert.deepEqual(view.handleMouse({ type: "wheel", wheelDelta: 3 }), { handled: true });
  assert.equal(rowsShown(screen())[0], 4);
  assert.equal(view.handleMouse({ type: "click" }), undefined);
  assert.ok(state.renders >= 7);
  assert.deepEqual(state.choices, []);                              // scrolling chooses nothing
});

test("Up and Down pick a choice, Enter takes it once, Esc stops", { skip }, () => {
  let { view, state, screen } = open(LONG);
  view.handleInput(KEY.down);
  view.handleInput(KEY.down);
  view.handleInput(KEY.up);
  assert.ok(screen().some((l: string) => l.includes("→ Correct it")));
  view.handleInput(KEY.enter);
  view.handleInput(KEY.enter);
  assert.deepEqual(state.choices, ["Correct it"]);
  ({ view, state } = open(LONG));
  for (let i = 0; i < 9; i++) view.handleInput(KEY.down);          // stops at the last choice
  view.handleInput(KEY.enter);
  assert.deepEqual(state.choices, ["Stop reviewing"]);
  ({ view, state } = open(LONG));
  view.handleInput(KEY.escape);
  assert.deepEqual(state.choices, [undefined]);
});

test("a short proposal is shown whole, without a position; a tiny terminal still shows some text and every choice", { skip }, () => {
  let lines = open("row 1 of the proposal\n\nrow 2 of the proposal").screen();
  assert.deepEqual(rowsShown(lines), [1, 2]);
  assert.ok(!lines.some((l: string) => l.includes("lines ")));
  lines = open(LONG, 8).screen();
  assert.equal(rowsShown(lines).length, pager.MIN_TEXT_ROWS);
  for (const o of OPTIONS) assert.ok(lines.some((l: string) => l.includes(o)));
});

test("the last line carries Pi's cursor marker, so a screen shorter than expected cuts the text, not the choices", { skip }, () => {
  const { view } = open(LONG);
  const lines = view.render(WIDTH);
  assert.ok(lines.at(-1).startsWith(tuiLib.CURSOR_MARKER));
  assert.equal(lines.filter((l: string) => l.includes(tuiLib.CURSOR_MARKER)).length, 1);
});

test("/train synthesize in the terminal UI shows a long proposal in the pager and approves it after scrolling", { skip }, async () => {
  const { default: training } = await import(join(ext, "training/index.ts"));
  const commands = new Map<string, any>();
  const execs: string[][] = [];
  let approved = false;
  const pi: any = {
    on: () => {}, sendUserMessage: () => {}, registerTool: () => {},
    events: { on: () => {}, emit: () => {} },
    registerCommand: (n: string, c: any) => commands.set(n, c),
    exec: async (_c: string, args: string[]) => {
      const a = args.filter((x) => x !== "--json" && x !== "--in-cos");
      execs.push(a);
      const out = (o: any) => ({ code: 0, stdout: JSON.stringify(o), stderr: "" });
      if (a[0] === "review" && a[1] === "next") return out(approved ? { proposal: null, text: "", waiting: 0 } : { proposal: { id: "pr-1", examples: [EXAMPLE] }, text: LONG, waiting: 1 });
      if (a[0] === "review" && a[1] === "approve") { approved = true; return out({ examples: 80, pairs: 80 }); }
      return out({});
    },
  };
  training(pi);
  const seen: string[][] = [];
  const notes: string[] = [];
  const ctx: any = {
    mode: "tui", hasUI: true, model: { id: "qwen3.5-4b-abl" }, isIdle: () => true,
    sessionManager: { getSessionFile: () => "/s/pager.jsonl" },
    ui: {
      notify: (m: string) => notes.push(m), setStatus: () => {},
      select: async () => { throw new Error("the terminal UI asks in the pager, not the select dialog"); },
      // Pi's ctx.ui.custom: build the component, then the person reads to the end and takes the first choice.
      custom: async (factory: any) => {
        let choice: string | undefined;
        const tui = { terminal: { rows: ROWS }, requestRender: () => {} };
        const view = await factory(tui, plain, new tuiLib.KeybindingsManager(tuiLib.TUI_KEYBINDINGS), (c: string) => { choice = c; });
        seen.push(view.render(WIDTH));
        view.handleInput(KEY.end);
        seen.push(view.render(WIDTH));
        view.handleInput(KEY.enter);
        return choice;
      },
    },
  };
  await commands.get("train").handler("synthesize", ctx);
  assert.ok(seen[0].length <= ROWS - pager.SCREEN_RESERVE);
  assert.equal(rowsShown(seen[0])[0], 1);
  assert.equal(rowsShown(seen[1]).at(-1), 80);
  assert.ok(seen[1].some((l) => l.includes("→ Keep them")));
  assert.ok(execs.some((a) => a.join(" ") === "review approve pr-1"));
  assert.ok(notes.includes("pr-1 approved: 80 examples kept for the next /train run."));
  assert.equal(notes.at(-1), "Done: the examples you approved are kept. /train run trains on them.");
});

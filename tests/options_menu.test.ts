// Tests for pi-agent/extensions/options/menu.ts, COS's one menu component, with Pi's own pi-tui (its key bindings and
// widths) and a fake terminal: moving, changing and opening rows in each key mode (standard, emacs, vim), the search
// as a filter with its shortcuts (typing, Ctrl+S, / with n/N), Esc clearing the search before going back, a row that
// closes the menu to run and reopens it where it was, a remote search after a pause, and the select fallback.
// Run: node --test tests/options_menu.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const piDir = join(homedir(), ".local/share/cos/pi/node_modules/@earendil-works/pi-coding-agent");
const tuiDir = join(piDir, "node_modules/@earendil-works/pi-tui");
const skip = existsSync(tuiDir) ? false : "COS's Pi is not installed (needs its pi-tui)";
const dir = mkdtempSync(join(tmpdir(), "options-menu-"));
const ext = join(dir, "extensions");
cpSync(join(repo, "pi-agent/extensions"), ext, { recursive: true });
if (!skip) {
  mkdirSync(join(ext, "node_modules/@earendil-works"), { recursive: true });
  symlinkSync(tuiDir, join(ext, "node_modules/@earendil-works/pi-tui"));
  symlinkSync(piDir, join(ext, "node_modules/@earendil-works/pi-coding-agent"));
}
after(() => rmSync(dir, { recursive: true, force: true }));

const tuiLib: any = skip ? {} : await import(join(tuiDir, "dist/index.js"));
const menu: any = skip ? {} : await import(join(ext, "options/menu.ts"));

/** Keys as a terminal sends them. */
const KEY = { up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", enter: "\r", escape: "\x1b", backspace: "\x7f",
  ctrlN: "\x0e", ctrlP: "\x10", ctrlS: "\x13", ctrlG: "\x07", ctrlD: "\x04", ctrlB: "\x02", end: "\x1b[F", space: " " };
const WIDTH = 70;
/** A theme that adds no colour, so the lines read as plain text. */
const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

/** A page of a toggle, a choice, a sub-page and a row that runs; state records what changed. */
function pages() {
  const state = { on: true, color: "red", ran: 0 };
  const colors = ["red", "green", "blue"];
  const sub: any = { id: "sub", title: "Sub", rows: () => [{ id: "s1", label: "Inner row", value: "x" }] };
  const root: any = {
    id: "root", title: "Options",
    rows: () => [
      { id: "on", label: "Switch", value: state.on ? "on" : "off", changed: !state.on, help: "Turns it on or off.", cycle: () => { state.on = !state.on; } },
      { id: "color", label: "Colour", value: state.color, cycle: (s: number) => { state.color = colors[(colors.indexOf(state.color) + s + 3) % 3]; } },
      { id: "sub", label: "More settings", open: () => sub },
      { id: "run", label: "Run a dialog", run: () => { state.ran += 1; } },
      { id: "env", label: "Forced", value: "off", locked: "COS_X", cycle: () => { throw new Error("locked rows never change"); } },
    ],
  };
  return { root, state };
}

/** The menu on a fake terminal in a key mode; records redraws and what it closed with. */
function open(page: any, mode: string, rows = 30, debounce = 0) {
  const out: { outcome: any[]; renders: number } = { outcome: [], renders: 0 };
  const tui = { terminal: { rows }, requestRender: () => { out.renders += 1; } };
  const keys = new tuiLib.KeybindingsManager(tuiLib.TUI_KEYBINDINGS);
  const view = menu.menuView(page, mode, tui, menu.lookOf(plain), keys, (o: any) => out.outcome.push(o), debounce);
  const screen = () => view.render(WIDTH).map((l: string) => l.replaceAll(tuiLib.CURSOR_MARKER, ""));
  const press = (...ks: string[]) => { for (const k of ks) view.handleInput(k); };
  const selected = () => screen().find((l: string) => l.startsWith("→"))?.slice(2).trim() ?? "";
  return { view, out, screen, press, selected };
}

test("arrows move, Enter changes a row in place, a locked row stays, and the selected row's help shows", { skip }, () => {
  const { root, state } = pages();
  const m = open(root, "standard");
  assert.match(m.selected(), /^Switch\s+on$/);
  assert.ok(m.screen().some((l: string) => l.includes("Turns it on or off.")));
  m.press(KEY.enter);
  assert.equal(state.on, false);
  assert.match(m.selected(), /^Switch\s+off •$/);                       // changed from its default
  m.press(KEY.down, KEY.space);
  assert.equal(state.color, "green");
  m.press(KEY.end, KEY.enter);
  assert.match(m.selected(), /^Forced\s+off \(set by COS_X\)$/);
  for (const l of m.screen()) assert.ok(tuiLib.visibleWidth(l) <= WIDTH, `wider than ${WIDTH}: ${l}`);
});

test("a page opens and Esc or ← goes back; Esc on the first page closes the menu", { skip }, () => {
  const { root } = pages();
  const m = open(root, "standard");
  m.press(KEY.down, KEY.down, KEY.enter);
  assert.ok(m.screen()[1].includes("Options › Sub"));
  m.press(KEY.left);
  assert.ok(m.screen()[1].includes("Options") && !m.screen()[1].includes("Sub"));
  m.press(KEY.right);
  m.press(KEY.escape, KEY.escape);
  assert.deepEqual(m.out.outcome, [undefined]);
});

test("a row that needs a dialog closes the menu with its action and the place to reopen at", { skip }, () => {
  const { root, state } = pages();
  const m = open(root, "standard");
  m.press(KEY.down, KEY.down, KEY.down, KEY.enter);
  const o = m.out.outcome[0];
  o.run();
  assert.equal(state.ran, 1);
  const again = open(o.frames, "standard");
  assert.match(again.selected(), /^Run a dialog/);
});

test("standard: typing filters the rows at once; Esc clears the search before going back", { skip }, () => {
  const { root } = pages();
  const m = open(root, "standard");
  m.press(..."colo");
  assert.ok(m.screen().some((l: string) => l.includes("Search: colo_")));
  assert.match(m.selected(), /^Colour/);
  assert.equal(m.screen().filter((l: string) => / {2}(Switch|More settings)/.test(l)).length, 0);
  m.press(KEY.backspace, KEY.backspace, KEY.backspace, KEY.backspace, ..."zzz");
  assert.ok(m.screen().some((l: string) => l.includes("Nothing matches.")));
  m.press(KEY.escape);
  assert.match(m.selected(), /^Switch/);
  assert.deepEqual(m.out.outcome, []);                                  // still open
});

test("emacs: Ctrl+N/P move, typing searches and Ctrl+S steps through the matches, Ctrl+G cancels", { skip }, () => {
  const { root } = pages();
  const m = open(root, "emacs");
  m.press(KEY.ctrlN, KEY.ctrlN);
  assert.match(m.selected(), /^More settings/);
  m.press(KEY.ctrlP);
  assert.match(m.selected(), /^Colour/);
  m.press(..."o");                                                     // Switch? no: Colour, More settings, Run a dialog, Forced
  const first = m.selected();
  m.press(KEY.ctrlS);
  assert.notEqual(m.selected(), first);
  m.press(KEY.ctrlG);                                                  // clears the search
  assert.ok(!m.screen().some((l: string) => l.includes("Search: o")));
  m.press(KEY.ctrlG);
  assert.deepEqual(m.out.outcome, [undefined]);
});

test("vim: j/k/gg/G move, / searches with n/N, letters never type, h goes back and q closes", { skip }, () => {
  const { root, state } = pages();
  const m = open(root, "vim");
  m.press("j", "j");
  assert.match(m.selected(), /^More settings/);
  m.press("g", "g");
  assert.match(m.selected(), /^Switch/);
  m.press("G");
  assert.match(m.selected(), /^Forced/);
  m.press("k", "k", "k", "k", "x", "c");                              // letters without / do nothing
  assert.match(m.selected(), /^Switch/);
  assert.equal(state.on, true);
  m.press("/", ..."r", KEY.enter);                                   // the search stays, typing stops
  const matches = m.screen().filter((l: string) => / {2}\S/.test(l) || l.startsWith("→")).length;
  assert.ok(matches >= 2);
  const first = m.selected();
  m.press("n");
  assert.notEqual(m.selected(), first);
  m.press("N");
  assert.equal(m.selected(), first);
  m.press("/", KEY.escape);                                          // a new search, dropped
  assert.ok(!m.screen().some((l: string) => l.includes("Search:")));
  m.press("j", "j", "l");
  assert.ok(m.screen()[1].includes("Sub"));
  m.press("h");
  assert.ok(!m.screen()[1].includes("Sub"));
  m.press("q");
  assert.deepEqual(m.out.outcome, [undefined]);
});

test("a long list scrolls to keep the selected row in view and says where it is", { skip }, () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: `r${i}`, label: `Row ${i + 1}` }));
  const m = open({ id: "long", title: "Long", rows: () => rows }, "vim", 20);
  for (let i = 0; i < 30; i++) m.press("j");
  assert.match(m.selected(), /^Row 31/);
  assert.match(m.screen()[1], /Long \d+-\d+ of 60/);
  assert.ok(m.screen().length <= 20 - menu.SCREEN_RESERVE + 1);
  m.press(KEY.ctrlD);
  assert.ok(Number(/Row (\d+)/.exec(m.selected())![1]) > 31);
});

test("a remote search replaces the rows after the pause; the local filter applies at once; a failure is shown", { skip }, async () => {
  const asked: string[] = [];
  let fail = false;
  const page = {
    id: "hf", title: "Hugging Face", rows: () => [{ id: "a", label: "alpha/local" }, { id: "b", label: "beta/local" }],
    remote: async (q: string) => { asked.push(q); if (fail) throw new Error("offline"); return [{ id: "r", label: `remote/${q}` }]; },
  };
  const m = open(page, "standard", 30, 5);
  m.press(..."al");
  assert.match(m.selected(), /^alpha\/local/);                        // filtered at once
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(asked, ["al"]);                                      // one search after the pause, not one per key
  assert.match(m.selected(), /^remote\/al/);
  fail = true;
  m.press("x");
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(m.screen().some((l: string) => l.includes("Search failed: offline")));
  m.press(KEY.backspace, KEY.backspace, KEY.backspace);
  assert.equal(asked.length, 2);                                        // under MIN_REMOTE characters: not asked
});

test("outside the terminal UI the same pages work with Pi's select dialog", { skip }, async () => {
  const { root, state } = pages();
  const answers = ["Switch: on", "More settings", undefined, "Run a dialog", "Forced: off", undefined];
  const notes: string[] = [];
  const titles: string[] = [];
  const ctx = { mode: "rpc", ui: { select: async (t: string) => { titles.push(t); return answers.shift(); }, notify: (m: string) => notes.push(m) } };
  await menu.openMenu(ctx, root, "standard");
  assert.equal(state.on, false);
  assert.equal(state.ran, 1);
  assert.deepEqual(titles, ["Options", "Options", "Sub", "Options", "Options", "Options"]);
  assert.deepEqual(notes, ["Forced: set by COS_X"]);
});

test("a search lists the rows whose name matches before those that match only in their help", { skip }, () => {
  const rows = [{ id: "a", label: "Models on this computer", help: "found in Hugging Face's cache" }, { id: "b", label: "Hugging Face" },
    { id: "c", label: "Voice" }];
  assert.deepEqual(menu.filterRows(rows, "hugging").map((r: any) => r.id), ["b", "a"]);
  assert.deepEqual(menu.filterRows(rows, "").map((r: any) => r.id), ["a", "b", "c"]);
});

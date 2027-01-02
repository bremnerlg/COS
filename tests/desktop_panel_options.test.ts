// Tests for cartridges/desktop/panel/PanelOptions.js, the COS panel's Options bar and menu (the TUI's bar.ts and
// menu.ts as data), on a small settings snapshot shaped like `cos-desktop options`. QML JavaScript, loaded as plain JS.
// Run: node --test tests/desktop_panel_options.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load, panel, plain } from "./panel_js.ts";

const Opt = load("PanelOptions.js");
/** The panel's English strings, as strings.t reads them. */
const en = JSON.parse(readFileSync(join(panel, "i18n/en.json"), "utf8"));
const w = Opt.words((k: string) => en[k] ?? k);

/** A snapshot: two groups (one with a sub-page), a toggle, a choice, numbers with and without a default, pages. */
const SNAP = {
  groups: [{ id: "assistant", label: "Assistant & modes", help: "Which assistant answers." }, { id: "lookup", label: "Lookup & sources", help: "Where COS looks." },
    { id: "interface", label: "Interface", help: "The bar and keys." }, { id: "empty", label: "Nothing here", help: "" }],
  settings: [
    { id: "assistant.default", group: "assistant", label: "Default assistant", help: "", type: "page", applies: "now", page: "assistant.default" },
    { id: "assistant.mode", group: "assistant", label: "Mode", help: "auto or a mode.", type: "choice", values: ["auto", "quick", "research"], labels: ["auto (chosen)", "quick", "research"], default: "auto", applies: "next prompt", value: "auto", changed: false, forced: "" },
    { id: "assistant.modes", group: "assistant", label: "Mode tuning", help: "", type: "page", applies: "next prompt", page: "assistant.modes" },
    { id: "mode.quick.temperature", group: "assistant.modes", label: "Quick: temperature", help: "Empty: the mode's own.", type: "number", min: 0, max: 2, default: null, applies: "next prompt", value: null, changed: false, forced: "" },
    { id: "lookup.strictness", group: "lookup", label: "Strictness", help: "How hard facts are checked.", type: "choice", values: ["off", "low", "medium", "absolute"], labels: ["Off", "Low", "Medium", "Absolute certainty"], default: "medium", applies: "next prompt", value: "medium", changed: false, forced: "" },
    { id: "lookup.maxClaims", group: "lookup", label: "Most claims checked", help: "", type: "number", min: 1, max: 30, default: 12, applies: "next prompt", value: 12, changed: false, forced: "" },
    { id: "lookup.sources", group: "lookup", label: "Sources", help: "Each source on or off.", type: "page", applies: "next prompt", page: "lookup.sources" },
    { id: "interface.hints", group: "interface", label: "Key hints", help: "", type: "toggle", default: true, applies: "now", value: true, changed: false, forced: "" },
    { id: "interface.notes", group: "interface", label: "Mode notes", help: "", type: "toggle", default: true, applies: "next prompt", value: false, changed: true, forced: "CART_DOCTRINE" },
  ],
  assistants: [{ ref: "local/a", id: "a", provider: "local", name: "C3P0", label: "C3P0 (a)" }, { ref: "local/b", id: "b", provider: "local", name: "Skynet", label: "Skynet (b)" }],
  defaultModel: "b", defaultProvider: "local", thinking: "medium", thinkingLevels: ["off", "low", "medium", "high"], used: true, chips: [],
  inCos: ["lookup.sources"],
};

/** Keys through the menu in a key mode; the last result (menu and act) and the view it shows. */
function keys(mode: string, list: string[], m = Opt.open("root")) {
  let r: any = { menu: m };
  for (const k of list) r = Opt.menuKey(r.menu, k, mode, SNAP, w, 8);
  const v = Opt.view(r.menu, SNAP, w);
  return { menu: r.menu, act: r.act && plain(r.act), title: v.title, row: v.row && v.row.label, rows: plain(v.rows.map((x: any) => x.label)) };
}

test("the first page lists the groups that have settings, then Reset everything", () => {
  assert.deepEqual(keys("standard", []).rows, ["Assistant & modes", "Lookup & sources", "Interface", "Reset everything"]);
  const g = keys("standard", ["\x1b[B", "\r"]);
  assert.equal(g.title, "Options › Lookup & sources");
  assert.deepEqual(g.rows, ["Strictness", "Most claims checked", "Sources", "Reset this page"]);
});

test("a row shows its value, locked rows name what decides them, a COS page says it opens in COS", () => {
  const rows = (page: string) => plain(Opt.page(SNAP, page, w).rows);
  const lookup = rows("group:lookup");
  assert.deepEqual(lookup.map((r: any) => [r.value, r.kind]), [["Medium", "cycle"], ["12", "edit"], [w.inCos, "cos"], [undefined, "reset"]]);
  assert.match(lookup[0].help, /How hard facts are checked\. · /);
  const iface = rows("group:interface");
  assert.equal(iface[1].locked, w.locked.replace("%1", "CART_DOCTRINE"));
  assert.equal(rows("group:assistant")[0].value, "Skynet");                  // the default assistant by name
  assert.equal(rows("group:assistant.modes")[0].value, w.modesOwn);          // a mode's own value when empty
});

test("searching the first page finds a setting in any group, labels first", () => {
  assert.deepEqual(keys("standard", [..."strict"]).rows, ["Strictness"]);
  assert.deepEqual(keys("standard", [..."claims"]).rows, ["Most claims checked"]);
  const typedThenCleared = keys("standard", [..."zz", "\x1b"]);
  assert.deepEqual(typedThenCleared.rows.length, 4);                          // Esc clears the search first
  assert.deepEqual(keys("standard", [..."zz", "\x1b", "\x1b"]).act, { type: "close" });
});

test("Standard: arrows move, Enter or → opens, ← or Esc goes back, Space changes a row", () => {
  assert.equal(keys("standard", ["\x1b[B", "\x1b[B", "\x1b[A"]).row, "Lookup & sources");
  assert.equal(keys("standard", ["\x1b[F"]).row, "Reset everything");
  assert.equal(keys("standard", ["\x1b[B", "\x1b[C", "\x1b[D"]).title, "Options");
  assert.deepEqual(keys("standard", ["\x1b[B", "\r", " "]).act, { type: "options", args: ["set", "lookup.strictness", '"absolute"'] });
});

test("Emacs: Ctrl+N/P move, Ctrl+F opens, Ctrl+B and Ctrl+G go back, Ctrl+S/R step through matches round the ends", () => {
  assert.equal(keys("emacs", ["\x0e", "\x0e", "\x10"]).row, "Lookup & sources");
  assert.equal(keys("emacs", ["\x0e", "\x06"]).title, "Options › Lookup & sources");
  assert.equal(keys("emacs", ["\x0e", "\x06", "\x02"]).title, "Options");
  assert.equal(keys("emacs", ["\x0e", "\x06", "\x07"]).title, "Options");
  assert.equal(keys("emacs", ["\x1b>"]).row, "Reset everything");
  assert.equal(keys("emacs", ["\x12"]).row, "Reset everything");             // Ctrl+R from the first row: round to the last
  assert.deepEqual(keys("emacs", [..."mode"]).rows.slice(0, 2), ["Mode", "Mode tuning"]);   // typing searches, labels first
});

test("Vim: j/k move, l opens, h goes back, gg/G, / searches with n/N, q closes, other letters do nothing", () => {
  assert.equal(keys("vim", ["j", "j", "k"]).row, "Lookup & sources");
  assert.equal(keys("vim", ["j", "l"]).title, "Options › Lookup & sources");
  assert.equal(keys("vim", ["j", "l", "h"]).title, "Options");
  assert.equal(keys("vim", ["G"]).row, "Reset everything");
  assert.equal(keys("vim", ["G", "g", "g"]).row, "Assistant & modes");
  assert.equal(keys("vim", ["g", "j", "g"]).row, "Lookup & sources");       // a lone g then another key: no jump
  const searched = keys("vim", ["/", ..."mode", "\r"]);
  assert.deepEqual([searched.rows.slice(0, 2), searched.menu.searching], [["Mode", "Mode tuning"], false]);
  assert.equal(keys("vim", ["/", ..."mode", "\r", "n"]).row, "Mode tuning");
  assert.equal(keys("vim", ["/", ..."mode", "\r", "N"]).row, searched.rows.at(-1));   // N from the first: round to the last
  assert.deepEqual(keys("vim", ["q"]).act, { type: "close" });
  assert.equal(keys("vim", ["x", "z"]).row, "Assistant & modes");
});

test("a number is edited on its row: Enter saves it, empty puts back the default, Esc or Ctrl+G leaves it", () => {
  const editing = (mode: string) => keys(mode, ["\x1b[B", "\r", "\x1b[B", "\r"]);
  const e = editing("standard");
  assert.equal(e.menu.edit.id, "lookup.maxClaims");
  assert.equal(e.menu.edit.ed.lines[0], "12");
  const saved = keys("standard", ["\x7f", "\x7f", ..."20", "\r"], e.menu);
  assert.deepEqual([saved.act, saved.menu.edit], [{ type: "options", args: ["set", "lookup.maxClaims", "20"] }, null]);
  assert.deepEqual(keys("standard", ["\x7f", "\x7f", "\r"], e.menu).act, { type: "options", args: ["set", "lookup.maxClaims", ""] });
  const bad = keys("standard", [..."x", "\r"], e.menu);
  assert.deepEqual([bad.act, bad.menu.note, !!bad.menu.edit], [undefined, "notNumber", true]);
  for (const mode of ["standard", "emacs", "vim"]) {
    assert.equal(keys(mode, ["\x07"], editing(mode).menu).menu.edit, null, `Ctrl+G in ${mode}`);
  }
  assert.equal(keys("emacs", ["\x1b"], editing("emacs").menu).menu.edit, null);
  const vimEsc = keys("vim", ["\x1b"], editing("vim").menu);                  // Esc from INSERT: NORMAL, still editing
  assert.equal(vimEsc.menu.edit.ed.vim.mode, "normal");
  assert.equal(keys("vim", ["\x1b"], vimEsc.menu).menu.edit, null);
});

test("a reset asks first: Y resets the page's settings, N, Esc or Ctrl+G does not", () => {
  const asked = keys("standard", ["\x1b[B", "\r", "\x1b[F", "\r"]);
  assert.equal(asked.menu.confirm.what, "Lookup & sources");                      // what the question names
  assert.deepEqual(keys("standard", ["y"], asked.menu).act, { type: "options", args: ["reset", "lookup.strictness", "lookup.maxClaims"] });
  for (const k of ["n", "\x1b", "\x07"]) {
    const r = keys("standard", [k], asked.menu);
    assert.deepEqual([r.act, r.menu.confirm], [undefined, null], JSON.stringify(k));
  }
});

test("the assistant and thinking pages choose, and a page only COS has asks COS to open it", () => {
  const assistants = keys("standard", ["\r", "\r"]);
  assert.deepEqual(assistants.rows, ["C3P0 (a)", "Skynet (b)"]);
  assert.deepEqual(keys("standard", ["\r"], assistants.menu).act, { type: "options", args: ["assistant", "local/a"] });
  const thinking = keys("standard", ["\r"], Opt.open("assistant.thinking"));
  assert.deepEqual(thinking.act, { type: "options", args: ["thinking", "off"] });
  assert.deepEqual(keys("standard", ["\x1b[B", "\r", "\x1b[B", "\x1b[B", "\r"]).act, { type: "cos", page: "lookup.sources" });
  assert.equal(keys("standard", ["\x1b[F", "\x1b[A", "\r", "\x1b[B", "\r"]).act, undefined);   // a locked row: nothing
});

test("the bar: the Options button, then the assistant and its mode; chips off leaves the button", () => {
  assert.deepEqual(plain(Opt.barEntries(SNAP, w)).map((e: any) => [e.text, e.page]), [[w.button, "root"], ["Skynet · " + w.auto, "group:assistant"]]);
  const off = { ...SNAP, settings: [...SNAP.settings, { id: "interface.chips", group: "interface", type: "toggle", value: false }] };
  assert.equal(Opt.barEntries(off, w).length, 1);
  assert.equal(Opt.barShown(SNAP), true);
  assert.equal(Opt.barHint({ ...SNAP, used: false }, (k: string) => k), "bar.firstHint");
  assert.equal(Opt.barHint(SNAP, (k: string) => k), "bar.hint");
  assert.equal(Opt.keyMode(SNAP), "standard");
});

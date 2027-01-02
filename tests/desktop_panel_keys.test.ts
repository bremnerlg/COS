// Tests for the COS panel's keys: cartridges/desktop/panel/PanelKeys.js (the question editor and the answer's keys),
// PanelOptions.js's bar keys and the generated EditKeys.js (the TUI's vim.ts and emacs.ts). They are QML JavaScript,
// loaded here as plain JS in a context without the methods the shell's engine lacks (panel_js.ts).
// Run: node --test tests/desktop_panel_keys.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { after } from "node:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { load, panel, plain } from "./panel_js.ts";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const FILES = ["EditKeys.js", "PanelKeys.js", "PanelOptions.js"];
const Keys = load("PanelKeys.js");
const Engines = load("EditKeys.js");
// the TUI's engines, from a copy beside COS's pi-tui (emacs.ts imports its matchesKey)
const tuiDir = join(homedir(), ".local/share/cos/pi/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui");
const skip = existsSync(tuiDir) ? false : "COS's Pi is not installed (needs its pi-tui)";
const copy = mkdtempSync(join(tmpdir(), "panel-keys-"));
after(() => rmSync(copy, { recursive: true, force: true }));
cpSync(join(repo, "pi-agent/extensions/options"), join(copy, "options"), { recursive: true });
if (!skip) { mkdirSync(join(copy, "node_modules/@earendil-works"), { recursive: true }); symlinkSync(tuiDir, join(copy, "node_modules/@earendil-works/pi-tui")); }
const tsVim: any = await import(join(copy, "options/vim.ts"));
const tsEmacs: any = skip ? {} : await import(join(copy, "options/emacs.ts"));

/** A repeatable stream of numbers in [0, 1) (so a failing sequence can be run again). */
function random(seed: number) { return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648); }
/** The lines the engines are tried on: words, punctuation, brackets, quotes and letters beyond ASCII. */
const LINES = ["say (hello, world) now", "  été: naïve \"quoted text\" [a, b]", "déjà-vu x=1; y = {z: 2}", ""];
const Opt = load("PanelOptions.js");
/** Type keys into a fresh editor in a key mode; the editor and the last key's result. */
function typed(mode: string, keys: string[]) {
  let ed = Keys.fresh([]), r: any = {};
  for (const k of keys) { r = Keys.editKey(ed, k, mode); ed = r.ed; }
  return { ed, text: Keys.text(ed), col: ed.col, last: r };
}

test("the panel's JS uses nothing the shell's engine lacks: no object spread, no \\p{} class, no regex flag s", () => {
  for (const f of FILES) {
    const code = readFileSync(join(panel, f), "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "");
    for (const [pattern, what] of [[/\{\s*\.\.\./, "object spread"], [/\\p\{/, "a \\p{} class"], [/\/[gimuy]*s[gimuy]*\.test\(|\/[gimuy]*s[gimuy]*[,)]/, "the s flag"]] as const)
      assert.ok(!pattern.test(code), `${f} uses ${what}`);
  }
});

test("EditKeys.js is what panel-keys.mjs makes from the TUI's vim.ts and emacs.ts", () => {
  const r = spawnSync(process.execPath, [join(repo, "cartridges/desktop/panel-keys.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("Qt key events become the terminal's codes the engines read", () => {
  const Q = Keys.QT, CTRL = 0x04000000, ALT = 0x08000000, SHIFT = 0x02000000, META = 0x10000000;
  assert.equal(Keys.termKey(0x56, "", CTRL), "\x16");                       // Ctrl+V
  assert.equal(Keys.termKey(0x56, "v", ALT), "\x1bv");                      // Alt+V
  assert.equal(Keys.termKey(0x3c, "<", ALT | SHIFT), "\x1b<");              // Alt+<
  assert.equal(Keys.termKey(Q.Return, "\r", ALT), "\x1b\r");                // Alt+Enter
  assert.equal(Keys.termKey(0x41, "a", META), "");                          // the desktop's own shortcut
  assert.equal(Keys.termKey(0x55, "", CTRL | SHIFT), "");                   // Ctrl+Shift+U: Unicode input
});

test("the question's editing keys follow each mode: Emacs' Ctrl+T, Vim's NORMAL commands, ↓ to the bar", () => {
  assert.equal(typed("emacs", [..."ab", "\x02", "\x14"]).text, "ba");       // Ctrl+B, Ctrl+T transposes
  assert.equal(typed("standard", [..."ab", "\x14"]).last.pass, "\x14");     // Standard: Ctrl+T is the panel's
  const v = typed("vim", [..."one two", "\x1b", "0", "d", "w"]);
  assert.deepEqual([v.text, v.ed.vim.mode], ["two", "normal"]);
  assert.equal(typed("vim", ["x", "\x1b", "\x1b"]).last.pass, "\x1b");      // Esc in NORMAL closes the panel
  assert.equal(typed("emacs", [..."hi", "\x1b[B"]).last.toBar, true);
  assert.equal(typed("vim", [..."hi", "\x1b", "j"]).last.toBar, true);
  assert.equal(typed("emacs", ["\x0e"]).last.pass, undefined);              // Emacs' Ctrl+N is a line down, not "new"
});

test("on an answer, Emacs rates with Alt+G/X and takes Ctrl+G as Esc; the other modes rate with Ctrl+G/X", () => {
  const act = (k: string, mode: string) => Keys.resultKey(k, mode);
  assert.deepEqual(["\x07", "\x18", "\x1bg", "\x1bx"].map((k) => act(k, "standard")), ["good", "bad", "", ""]);
  assert.deepEqual(["\x07", "\x18", "\x1bg", "\x1bx"].map((k) => act(k, "vim")), ["good", "bad", "", ""]);
  assert.deepEqual(["\x07", "\x18", "\x1bg", "\x1bx"].map((k) => act(k, "emacs")), ["dismiss", "", "good", "bad"]);
  for (const mode of ["standard", "emacs", "vim"]) {
    assert.deepEqual(["\x1b", "\x1bn", "\x03", "\x14", "\r", "\x1b[B", "q"].map((k) => act(k, mode)),
      ["dismiss", "new", "copy", "terminal", "submit", "bar", "follow"], mode);
    assert.deepEqual(["\x1b[5~", "\x1b[6~", "\x1b[H", "\x1b[F"].map((k) => act(k, mode)), ["pageUp", "pageDown", "top", "bottom"], mode);
  }
  assert.equal(act("\x0e", "standard"), "new");
  assert.equal(act("\x0e", "emacs"), "lineDown");                          // Ctrl+N/P move in Emacs
  assert.equal(act("\x1bw", "emacs"), "copy");                             // Alt+W: Emacs' copy
});

test("the answer scrolls with each mode's keys", () => {
  assert.deepEqual(["\x16", "\x1bv", "\x1b<", "\x1b>", "\x10"].map((k) => Keys.resultKey(k, "emacs")),
    ["pageDown", "pageUp", "top", "bottom", "lineUp"]);
  assert.deepEqual(["\x06", "\x02", "\x04", "\x15", "\x05", "\x19"].map((k) => Keys.resultKey(k, "vim")),
    ["pageDown", "pageUp", "halfDown", "halfUp", "lineDown", "lineUp"]);
  assert.deepEqual(["\x06", "\x16"].map((k) => Keys.resultKey(k, "standard")), ["", ""]);
});

test("Esc stops an answer being written in every mode, and Ctrl+G does in Emacs", () => {
  assert.deepEqual(["standard", "emacs", "vim"].map((m) => Keys.stopKey("\x1b", m)), [true, true, true]);
  assert.deepEqual(["standard", "emacs", "vim"].map((m) => Keys.stopKey("\x07", m)), [false, true, false]);
});

test("the Options bar moves with Vim's h/l and Emacs' Ctrl+B/F, and goes back with k, Ctrl+P or Ctrl+G", () => {
  const bar = (k: string, mode: string, index = 1) => plain(Opt.barKey(index, 3, k, mode));
  assert.deepEqual(bar("\x06", "emacs"), { index: 2, result: "stay" });
  assert.deepEqual(bar("\x02", "emacs"), { index: 0, result: "stay" });
  assert.deepEqual(bar("\x0e", "emacs"), { index: 1, result: "stay" });
  assert.deepEqual([bar("\x10", "emacs").result, bar("\x07", "emacs").result, bar("k", "vim").result], ["leave", "leave", "leave"]);
  assert.deepEqual(bar("l", "vim"), { index: 2, result: "stay" });
  assert.deepEqual([bar("\x06", "standard").result, bar("l", "standard").result, bar("l", "emacs").result], ["type", "type", "type"]);
  assert.deepEqual(bar("\x1b[C", "standard", 2), { index: 0, result: "stay" });   // → wraps round
});

test("the generated Vim engine gives the TUI's steps on random key sequences", () => {
  const next = random(7);
  const KEYS = [..."hjklwbeWBE0^$gGfFtT;,xXrdcyDCYsSpPJu.iIaAoO~23(\"[{w", "\x1b", "\x12", "\x1b", "iw", "a(", "i\""];
  for (let run = 0; run < 400; run++) {
    const pick = () => KEYS[Math.floor(next() * KEYS.length)];
    let a = { state: tsVim.freshVim(), b: { lines: LINES.slice(0, 1 + (run % 4)), line: 0, col: run % 7 } };
    let g = { state: Engines.freshVim(), b: plain(a.b) };
    a.state = tsVim.vimKey(a.state, a.b, "\x1b").state; g.state = Engines.vimKey(g.state, g.b, "\x1b").state;     // NORMAL
    const typedKeys: string[] = [];
    for (let i = 0; i < 14; i++) {
      for (const key of pick()) {
        typedKeys.push(key);
        const sa = tsVim.vimKey(a.state, a.b, key), sg = Engines.vimKey(g.state, g.b, key);
        assert.deepEqual(plain(sg), plain(sa), `keys ${JSON.stringify(typedKeys.join(""))} from ${JSON.stringify(a.b)}`);
        a = { state: sa.state ?? a.state, b: sa.buffer ?? a.b };
        g = { state: sg.state ?? g.state, b: sg.buffer ?? g.b };
      }
    }
  }
});

test("the generated Emacs engine gives the TUI's steps", { skip }, () => {
  const KEYS = ["\x10", "\x0e", "\x14", "\x1bt", "\x1bu", "\x1bl", "\x1bc", "\x1f", "\x1b<", "\x1b>", "\x07", "a", "\x1b[A"];
  for (const [i, line] of LINES.entries()) for (let col = 0; col <= line.length; col++) for (const key of KEYS) {
    const b = { lines: LINES.slice(i, i + 2), line: 0, col };
    assert.deepEqual(plain(Engines.emacsKey(plain(b), key) ?? null), plain(tsEmacs.emacsKey(b, key) ?? null), `${JSON.stringify(key)} at ${col} of ${JSON.stringify(line)}`);
  }
});

test("WORD_CHAR, the shell's stand-in for \\p{L}\\p{N}_, agrees with it on letters of several scripts", () => {
  const WORD = /[\p{L}\p{N}_]/u;
  const sample = "aZ_09éßøÆñ ΩαЖжԱաאבعربی०१हिकไทย๑ひカ漢字한글 .,;:!?-+*/()[]{}\"'`@#$%^&~|\\<>=\t";
  for (const ch of sample) assert.equal(Engines.WORD_CHAR.test(ch), WORD.test(ch), `${JSON.stringify(ch)} U+${ch.codePointAt(0)!.toString(16)}`);
});

test("the Standard keys: a word cut and put back, the one cut before, undo, history and the jump to a character", () => {
  assert.equal(typed("standard", [..."one two", "\x17"]).text, "one ");                           // Ctrl+W
  assert.equal(typed("standard", [..."one two", "\x17", "\x19"]).text, "one two");               // Ctrl+Y
  assert.equal(typed("standard", [..."ab cd", "\x17", "\x17", "x", "\x19", "\x1by"]).text, "xab cd");   // cuts in a row join
  assert.equal(typed("standard", [..."ab cd", "\x17", "\x1b[D", "\x17", "x", "\x19", "\x1by"]).text, "xcd ");  // Alt+Y: the one before
  assert.equal(typed("standard", [..."abc", "\x1f"]).text, "");                                     // Ctrl+- undoes the typing
  assert.equal(typed("standard", [..."abc", "\x1b[D", "\x1b[D", "\x0b"]).text, "a");                // Ctrl+K
  const jump = typed("standard", [..."find the x here", "\x01", "\x1d", "x"]);                       // Ctrl+] x
  assert.equal(jump.col, 9);
  let ed = Keys.fresh(["first question", "second question"]);
  ed = Keys.editKey(ed, "\x1b[A", "standard").ed;                                                  // ↑: the last asked
  assert.equal(Keys.text(ed), "second question");
  ed = Keys.editKey(ed, "\x1b[A", "standard").ed;
  assert.equal(Keys.text(ed), "first question");
  ed = Keys.editKey(Keys.editKey(ed, "\x1b[B", "standard").ed, "\x1b[B", "standard").ed;           // ↓ ↓: back to the draft
  assert.equal(Keys.text(ed), "");
});

test("the Standard keys do what Pi's own editor does", { skip }, async () => {
  const tui: any = await import(join(tuiDir, "dist/index.js"));
  tui.setKeybindings(new tui.KeybindingsManager(tui.TUI_KEYBINDINGS));
  const theme = { borderColor: (t: string) => t, selectList: { selectedPrefix: (t: string) => t, selectedText: (t: string) => t, description: (t: string) => t, scrollInfo: (t: string) => t, noMatch: (t: string) => t } };
  const pi = (keys: string[]) => {
    const e = new tui.Editor({ requestRender() {}, terminal: { rows: 30, columns: 80 } }, theme);
    for (const k of keys) e.handleInput(k);
    return { text: e.getText(), col: e.getCursor().col };
  };
  const SEQUENCES = [
    [..."one two three", "\x17", "\x17", "\x19"], [..."one two", "\x01", "\x1bf", "\x1bd"], [..."one two", "\x1bb", "\x0b", "\x19", "\x19"],
    [..."a b c", "\x17", "\x1b[D", "\x17", "\x19", "\x1by", "\x1by"], [..."word", "\x1b\x7f", ..."new"], [..."abc", "\x02", "\x02", "\x04"],
    [..."hello world", "\x01", "\x1d", "w", "\x15"], [..."x-y z", "\x1b[1;5D", "\x1b[1;5D", "\x7f"], [..."one", "\x1f", ..."two"],
    [..."ab", "\x1b[D", ..."cd", "\x1f"], [..."ab", "\x1b[D", ..."cd", "\x1f", "\x1f"],                // undo steps around a move
    [..."one", "\x1b[13;2u", ..."two", "\x17", "\x1b[A", "\x05", "\x17", "\x19"],                          // kills on two lines
    [..."ab cd", "\x17", "\x19", "x", "\x1by"], [..."ab cd", "\x17", "\x1b[D", "\x17", "\x19", "\x1b[C", "\x1by"],
    [..."one two", "\x17", "\x17", "\x19", "\x1f"], [..."a\nb"], [..."abc", "\x01", "\x0b", "\x0b", "\x19"],
  ];
  for (const keys of SEQUENCES) {
    const p = pi(keys), mine = typed("standard", keys);
    assert.deepEqual({ text: mine.text, col: mine.col }, p, JSON.stringify(keys.join("")));
  }
});

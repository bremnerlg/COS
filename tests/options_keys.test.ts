// Tests for the prompt's editing keys: the Vim engine (pi-agent/extensions/options/vim.ts), the Emacs keys
// (emacs.ts), and COS's editor (editor.ts) on Pi's own editor with its key bindings: ↓ to the Options bar only on the
// last line with no menu and no history, a bracketed paste never read as Vim commands, undo and redo, the mode in the
// border, and a settings command typed alone opening its page.
// Run: node --test tests/options_keys.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const piDir = join(homedir(), ".local/share/cos/pi/node_modules/@earendil-works/pi-coding-agent");
const tuiDir = join(piDir, "node_modules/@earendil-works/pi-tui");
const skip = existsSync(tuiDir) ? false : "COS's Pi is not installed (needs its pi-tui)";
const dir = mkdtempSync(join(tmpdir(), "options-keys-"));
const ext = join(dir, "extensions");
cpSync(join(repo, "pi-agent/extensions"), ext, { recursive: true });
if (!skip) {
  mkdirSync(join(ext, "node_modules/@earendil-works"), { recursive: true });
  symlinkSync(tuiDir, join(ext, "node_modules/@earendil-works/pi-tui"));
  symlinkSync(piDir, join(ext, "node_modules/@earendil-works/pi-coding-agent"));
}
after(() => rmSync(dir, { recursive: true, force: true }));

const tuiLib: any = skip ? {} : await import(join(tuiDir, "dist/index.js"));
/** Pi's app key bindings (its editor's, and app.interrupt on Esc, as the running app has them). */
const appKeys: any = skip ? {} : await import(join(piDir, "dist/core/keybindings.js"));
const vim: any = skip ? {} : await import(join(ext, "options/vim.ts"));
const emacs: any = skip ? {} : await import(join(ext, "options/emacs.ts"));
const editorMod: any = skip ? {} : await import(join(ext, "options/editor.ts"));

const ESC = "\x1b";

/** Run keys through the Vim engine from text (a | marks the cursor), starting in NORMAL; returns the text with the
 *  cursor marked, the state, and every step's extra effects. */
function vimRun(start: string, keys: string[], state?: any) {
  const lines = start.split("\n");
  const line = lines.findIndex((l) => l.includes("|"));
  const col = lines[line].indexOf("|");
  lines[line] = lines[line].replace("|", "");
  let b = { lines, line, col };
  let s = state ?? { ...vim.freshVim(), mode: "normal" };
  const effects: any[] = [];
  for (const k of keys) {
    const step = vim.vimKey(s, b, k);
    s = step.state;
    if (step.buffer) b = step.buffer;
    if (step.pass !== undefined && s.mode === "insert" && step.pass.length === 1) {         // typing in INSERT
      const l = b.lines[b.line];
      b = { ...b, lines: b.lines.map((x: string, i: number) => (i === b.line ? l.slice(0, b.col) + step.pass + l.slice(b.col) : x)), col: b.col + 1 };
    } else if (step.pass !== undefined || step.undo || step.edge || step.replay || step.redoTo) effects.push(step);
  }
  const out = b.lines.map((l: string, i: number) => (i === b.line ? l.slice(0, b.col) + "|" + l.slice(b.col) : l)).join("\n");
  return { out, state: s, effects };
}
const keys = (s: string) => [...s];

test("vim moves: h l w b e W B E 0 ^ $ f t F T ; , gg G and counts", { skip }, () => {
  const cases: Array<[string, string, string]> = [
    ["|hello world", "w", "hello |world"], ["hello |world", "b", "|hello world"], ["|hello world", "e", "hell|o world"],
    ["|a.b c", "W", "a.b |c"], ["a.b |c", "B", "|a.b c"], ["|a.b c", "E", "a.|b c"], ["|a.b c", "w", "a|.b c"],
    ["  x|yz", "0", "|  xyz"], ["  x|yz", "^", "  |xyz"], ["|abc", "$", "ab|c"], ["|abc", "l", "a|bc"], ["a|bc", "h", "|abc"],
    ["|a,b,c", "f,", "a|,b,c"], ["|a,b,c", "t,", "|a,b,c"], ["|ab,c", "t,", "a|b,c"], ["a,b,|c", "F,", "a,b|,c"], ["a,b,|c", "T,", "a,b,|c"],
    ["|a,b,c", "f,;", "a,b|,c"], ["|a,b,c", "f,;,", "a|,b,c"], ["|one two three", "2w", "one two |three"],
    ["x\ny\n|z", "gg", "|x\ny\nz"], ["|x\ny\nz", "G", "x\ny\n|z"], ["|x\ny\nz", "2G", "x\n|y\nz"], ["|ab\ncd", "j", "ab\n|cd"],
    ["|one\ntwo", "w", "one\n|two"], ["|abc", "5l", "ab|c"], ["|abc", "fz", "|abc"],
  ];
  for (const [from, k, want] of cases) assert.equal(vimRun(from, keys(k)).out, want, `${from} ${k}`);
});

test("vim operators with moves and text objects, lines, and the register", { skip }, () => {
  const cases: Array<[string, string, string]> = [
    ["|hello world", "dw", "|world"], ["hello |world", "dw", "hello| "], ["|one two three", "d2w", "|three"], ["|one two three", "2dw", "|three"],
    ["|hello world", "de", "| world"], ["hello w|orld", "db", "hello |orld"], ["ab|cdef", "d$", "a|b"], ["ab|cdef", "D", "a|b"],
    ["ab|cdef", "d0", "|cdef"], ["|a,b,c", "dt,", "|,b,c"], ["|a,b,c", "df,", "|b,c"],
    ["one\n|two\nthree", "dd", "one\n|three"], ["|one\ntwo\nthree", "2dd", "|three"], ["|one\ntwo\nthree", "dj", "|three"],
    ["one\ntwo\n|three", "dk", "|one"], ["|only", "dd", "|"], ["say he|llo there", "diw", "say | there"], ["say he|llo there", "daw", "say |there"],
    ['x "a|b c" y', 'di"', 'x "|" y'], ['x "a|b c" y', 'da"', "x | y"], ["f(a, |b)", "di(", "f(|)"], ["f(a, |b)", "da(", "|f"],
    ["[1, |2]", "di[", "[|]"], ["{ x: |1 }", "diB", "{|}"], ["a|bc", "x", "a|c"], ["ab|c", "X", "a|c"], ["|abc", "2x", "|c"],
    ["|abc", "rz", "|zbc"], ["|abc", "2rz", "z|zc"], ["|abC", "~~~", "AB|c"], ["|one\ntwo", "J", "one| two"],
    ["|one\n  two\nthree", "3J", "one two| three"], ["|hello", "yw$p", "hellohell|o"], ["|one\ntwo", "yyjp", "one\ntwo\n|one"],
    ["|one\ntwo", "ddp", "two\n|one"], ["o|ne\ntwo", "yyP", "|one\none\ntwo"], ["|ab", "xp", "b|a"],
  ];
  for (const [from, k, want] of cases) assert.equal(vimRun(from, keys(k)).out, want, `${from} ${k}`);
});

test("vim inserting: i I a A o O, c and s change then type, Esc steps back, and . repeats the change", { skip }, () => {
  const cases: Array<[string, string[], string]> = [
    ["a|bc", ["i", "X", ESC], "a|Xbc"], ["  a|bc", ["I", "X", ESC], "  |Xabc"], ["a|bc", ["a", "X", ESC], "ab|Xc"],
    ["a|bc", ["A", "X", ESC], "abc|X"], ["|ab", ["o", "X", ESC], "ab\n|X"], ["|ab", ["O", "X", ESC], "|X\nab"],
    ["|hello world", ["c", "w", "h", "i", ESC], "h|i world"], ["|hello world", ["c", "c", "n", "e", "w", ESC], "ne|w"],
    ["|abc", ["s", "X", ESC], "|Xbc"], ["|ab\ncd", ["S", "X", ESC], "|X\ncd"], ["ab|cd", ["C", "X", ESC], "ab|X"],
    ["|a b c", ["d", "w", "."], "|c"], ["|abc", ["x", "2", "."], "|"],
  ];
  for (const [from, k, want] of cases) {
    let r = vimRun(from, k);
    // . comes back as keys to run again: run them as the editor would
    while (r.effects.some((e: any) => e.replay)) {
      const replay = r.effects.find((e: any) => e.replay).replay;
      r = vimRun(r.out, replay, r.state);
    }
    assert.equal(r.out, want, `${from} ${k.join("")}`);
  }
});

test("vim: Esc in NORMAL and control keys go to Pi, u asks for Pi's undo, Ctrl+R redoes, edges are reported", { skip }, () => {
  let r = vimRun("|abc", [ESC]);
  assert.equal(r.effects[0].pass, ESC);                                 // Pi interrupts
  r = vimRun("|abc", ["d", ESC]);                                       // a half-typed command is dropped, not passed
  assert.deepEqual(r.effects, []);
  r = vimRun("|abc", ["\r"]);
  assert.equal(r.effects[0].pass, "\r");                                // Enter submits
  r = vimRun("|abc", ["u"]);
  assert.equal(r.effects[0].undo, true);
  assert.equal(r.state.redo.length, 1);
  r = vimRun("|abc", ["\x12"], r.state);
  assert.deepEqual(r.effects[0].redoTo.lines, ["abc"]);
  assert.equal(vimRun("|abc", ["k"]).effects[0].edge, "up");
  assert.equal(vimRun("|abc", ["j"]).effects[0].edge, "down");
  assert.equal(vimRun("a\n|b", ["j"]).effects[0].edge, "down");
  assert.deepEqual(vimRun("|a\nb", ["j"]).effects, []);
  assert.equal(vim.modeLabel(vim.freshVim()), " -- INSERT -- ");
});

test("emacs keys: transpose, case, start and end, and the ones handed to Pi", { skip }, () => {
  const run = (text: string, key: string) => {
    const col = text.indexOf("|");
    const lines = text.replace("|", "").split("\n");
    const step = emacs.emacsKey({ lines: [lines[0], ...lines.slice(1)], line: 0, col }, key);
    if (!step?.buffer) return step;
    const b = step.buffer;
    return b.lines.map((l: string, i: number) => (i === b.line ? l.slice(0, b.col) + "|" + l.slice(b.col) : l)).join("\n");
  };
  assert.equal(run("ab|cd", "\x14"), "acb|d");                          // Ctrl+T
  assert.equal(run("abcd|", "\x14"), "abdc|");
  assert.equal(run("one |two three", "\x1bt"), "two one| three");       // Alt+T
  assert.equal(run("say |hello there", "\x1bu"), "say HELLO| there");   // Alt+U
  assert.equal(run("say |HELLO", "\x1bl"), "say hello|");               // Alt+L
  assert.equal(run("say |hELLO", "\x1bc"), "say Hello|");               // Alt+C
  assert.equal(run("a|b\ncd", "\x1b>"), "ab\ncd|");
  assert.equal(run("ab\nc|d", "\x1b<"), "|ab\ncd");
  assert.deepEqual(emacs.emacsKey({ lines: ["x"], line: 0, col: 0 }, "\x10"), { send: "\x1b[A" });   // Ctrl+P
  assert.deepEqual(emacs.emacsKey({ lines: ["x"], line: 0, col: 0 }, "\x0e"), { send: "\x1b[B" });   // Ctrl+N
  assert.deepEqual(emacs.emacsKey({ lines: ["x"], line: 0, col: 0 }, "\x1f"), { undo: true });       // Ctrl+_
  assert.equal(emacs.emacsKey({ lines: ["x"], line: 0, col: 0 }, "a"), undefined);
});

/** COS's editor on Pi's editor with a fake terminal, a bar of two entries and a key mode. */
function makeEditor(mode: string) {
  const opened: string[] = [];
  const reply = { busy: false, interrupted: 0 };                       // a reply being written, and Esc reaching Pi
  const settingsPages: string[] = [];
  const bar = {
    focused: false, index: 0, hint: () => "↓ to choose", redraw: () => undefined,
    entries: () => [{ id: "options", text: () => "⚙ Options", open: () => opened.push("options") },
      { id: "sources", text: () => "Sources 3/4", open: () => opened.push("sources") }],
  };
  const tui = { requestRender: () => undefined, terminal: { rows: 30, columns: 80 } };
  const kb = new tuiLib.KeybindingsManager(appKeys.KEYBINDINGS);
  tuiLib.setKeybindings(kb);
  const theme = { borderColor: (s: string) => s, selectList: { selectedPrefix: (s: string) => s, selectedText: (s: string) => s, description: (s: string) => s, scrollInfo: (s: string) => s, noMatch: (s: string) => s } };
  const ed = new editorMod.CosEditor(tui, theme, kb, {
    bar, keyMode: () => mode, onCommand: (text: string) => { if (/^\/(mode|source)$/.test(text)) { settingsPages.push(text.slice(1)); return true; } return false; },
    busy: () => reply.busy,
  });
  ed.onEscape = () => { reply.interrupted += 1; };
  const submitted: string[] = [];
  ed.onSubmit = (t: string) => submitted.push(t);
  const type = (...ks: string[]) => { for (const k of ks) ed.handleInput(k); };
  return { ed, bar, opened, settingsPages, submitted, type, reply };
}

test("while a reply is written, one Esc stops it in Vim's INSERT and Ctrl+G does in Emacs; idle, they keep their meaning", { skip }, () => {
  const v = makeEditor("vim");
  v.type(..."hi");
  v.reply.busy = true;
  v.type("\x1b");
  assert.deepEqual([v.reply.interrupted, v.ed.vim.mode], [1, "insert"]);   // stopped at once; still typing
  v.reply.busy = false;
  v.type("\x1b");
  assert.deepEqual([v.reply.interrupted, v.ed.vim.mode], [1, "normal"]);   // idle: Esc is Vim's again
  const e = makeEditor("emacs");
  e.type("\x07");                                                        // Ctrl+G idle: nothing to quit
  assert.equal(e.reply.interrupted, 0);
  e.reply.busy = true;
  e.type("\x07");
  assert.equal(e.reply.interrupted, 1);
});

test("in Emacs mode the bar moves with Ctrl+B/F, stays on Ctrl+N and goes back on Ctrl+P or Ctrl+G", { skip }, () => {
  const e = makeEditor("emacs");
  e.type(..."one");
  e.type("\x0e");                                                        // Ctrl+N on the last line: the bar
  assert.equal(e.bar.focused, true);
  e.type("\x06");                                                        // Ctrl+F
  assert.equal(e.bar.index, 1);
  e.type("\x02", "\x0e");                                                // Ctrl+B, then Ctrl+N stays
  assert.deepEqual([e.bar.index, e.bar.focused], [0, true]);
  e.type("\x07");                                                        // Ctrl+G: back to the prompt
  assert.equal(e.bar.focused, false);
  e.type("\x0e", "\x10");                                                // Ctrl+P: back too
  assert.equal(e.bar.focused, false);
  assert.equal(e.ed.getText(), "one");                                    // nothing was typed or moved in the prompt
  assert.equal(e.reply.interrupted, 0);
});

test("↓ reaches the bar from the last line only; ←→ Enter open an entry; ↑ and typing go back", { skip }, () => {
  const e = makeEditor("standard");
  e.type(..."line one", "\x1b\r", ..."two");                            // Alt+Enter: a new line
  assert.equal(e.ed.getText(), "line one\ntwo");
  e.type("\x1b[A");                                                     // up to the first line
  e.type("\x1b[B");                                                     // down: to the last line, not the bar
  assert.equal(e.bar.focused, false);
  e.type("\x1b[B");
  assert.equal(e.bar.focused, true);
  e.type("\x1b[C", "\r");
  assert.deepEqual(e.opened, ["sources"]);
  assert.equal(e.bar.focused, false);
  e.type("\x1b[B", "\x1b[A");
  assert.equal(e.bar.focused, false);
  e.type("\x1b[B", "x");                                                // typing leaves the bar and is typed
  assert.equal(e.bar.focused, false);
  assert.equal(e.ed.getText(), "line one\ntwox");
  assert.deepEqual(e.submitted, []);
});

test("↓ does not leave the prompt while history is browsed", { skip }, () => {
  const e = makeEditor("standard");
  e.ed.addToHistory("earlier prompt");
  e.type("\x1b[A");                                                     // history: the earlier prompt
  assert.equal(e.ed.getText(), "earlier prompt");
  e.type("\x1b[B");                                                     // back out of history, not to the bar
  assert.equal(e.bar.focused, false);
  assert.equal(e.ed.getText(), "");
  e.type("\x1b[B");
  assert.equal(e.bar.focused, true);
});

test("vim in the editor: NORMAL edits are one undo step each, paste is text, j reaches the bar, the border shows the mode", { skip }, () => {
  const e = makeEditor("vim");
  e.type(..."hello big world", ESC);
  assert.equal(e.ed.vim.mode, "normal");
  e.type("0", "w", "d", "w");
  assert.equal(e.ed.getText(), "hello world");
  e.type("u");
  assert.equal(e.ed.getText(), "hello big world");
  e.type("\x12");
  assert.equal(e.ed.getText(), "hello world");
  e.type("\x1b[200~dd x\x1b[201~");                                    // pasted in NORMAL: inserted, never run
  assert.ok(e.ed.getText().includes("dd x"));
  assert.ok(e.ed.render(60).at(-1).includes("-- NORMAL --"));
  e.type("j");
  assert.equal(e.bar.focused, true);
  e.type("l", " ");
  assert.deepEqual(e.opened, ["sources"]);
  e.type("i");
  assert.equal(e.ed.vim.mode, "insert");
  assert.ok(e.ed.render(60).at(-1).includes("-- INSERT --"));
});

test("emacs in the editor: Ctrl+T swaps and Ctrl+_ undoes it", { skip }, () => {
  const e = makeEditor("emacs");
  e.type(..."ab");
  e.type("\x14");
  assert.equal(e.ed.getText(), "ba");
  e.type("\x1f");
  assert.equal(e.ed.getText(), "ab");
});

test("Enter on a slash command asks COS first: one it takes is not submitted, the others are", { skip }, () => {
  const e = makeEditor("standard");
  e.type(..."/mode", "\r");
  assert.deepEqual(e.settingsPages, ["mode"]);
  assert.deepEqual(e.submitted, []);
  assert.equal(e.ed.getText(), "");
  e.type(..."/mode research", "\r");
  e.type(..."/research why", "\r");
  assert.deepEqual(e.submitted, ["/mode research", "/research why"]);
});

.pragma library
.import "EditKeys.js" as Engines

// The COS panel's question editor, with the keys of COS's prompt in the terminal (pi-agent/extensions/options):
//  - Standard: Pi's editor keys. ← → Ctrl+B/F a character, Alt+B/F (Alt or Ctrl with ← →) a word, Home/End and
//    Ctrl+A/E the line, Backspace, Delete and Ctrl+D, Ctrl+W and Alt+Backspace a word back, Alt+D a word on, Ctrl+U
//    and Ctrl+K to the line's start or end, Ctrl+Y puts back what was cut and Alt+Y the one before, Ctrl+- undoes,
//    Ctrl+] and Ctrl+Alt+] jump to the next or previous character typed, Shift+Enter a new line, ↑ ↓ lines and then
//    the questions asked before.
//  - Emacs: those, and emacs.ts's own (Ctrl+P/N, Ctrl+T, Alt+T, Alt+U/L/C, Ctrl+_, Alt+< Alt+>, Ctrl+G).
//  - Vim: vim.ts's NORMAL and INSERT modes over the same editor.
// EditKeys.js is the TUI's vim.ts and emacs.ts, made runnable here by cartridges/desktop/panel-keys.mjs; this file
// applies their steps the way the TUI's editor.ts does. Keys travel as the terminal's codes (termKey), which is what
// the engines read. ↓ on the last line (and Vim's j there) gives the keyboard to the Options bar, as in the TUI.

var ESC = "\x1b", UP = "\x1b[A", DOWN = "\x1b[B", RIGHT = "\x1b[C", LEFT = "\x1b[D", HOME = "\x1b[H", END = "\x1b[F"
var DELETE = "\x1b[3~", BACKSPACE = "\x7f", ENTER = "\r", NEWLINE = "\n", TAB = "\t", PG_UP = "\x1b[5~", PG_DOWN = "\x1b[6~"
var ALT_LEFT = "\x1b[1;3D", ALT_RIGHT = "\x1b[1;3C", CTRL_LEFT = "\x1b[1;5D", CTRL_RIGHT = "\x1b[1;5C"
var ALT_BACKSPACE = "\x1b\x7f", ALT_DELETE = "\x1b[3;3~", ALT_ENTER = "\x1b\r", SHIFT_ENTER = "\x1b[13;2u"
var UNDO = "\x1f", JUMP = "\x1d", JUMP_BACK = "\x1b\x1d"
var MAX_UNDO = 100            // undo steps kept
var MAX_KILLS = 20            // pieces of cut text kept for Ctrl+Y and Alt+Y
var MAX_HISTORY = 50          // questions asked before, for ↑

// Qt's key codes the panel turns into the terminal's (Qt.Key_* values, which are fixed)
var QT = { Escape: 0x01000000, Tab: 0x01000001, Backtab: 0x01000002, Backspace: 0x01000003, Return: 0x01000004, Enter: 0x01000005,
  Delete: 0x01000007, Home: 0x01000010, End: 0x01000011, Left: 0x01000012, Up: 0x01000013, Right: 0x01000014, Down: 0x01000015,
  PageUp: 0x01000016, PageDown: 0x01000017, Minus: 0x2d, Underscore: 0x5f, BracketRight: 0x5d }
var SHIFT = 0x02000000, CTRL = 0x04000000, ALT = 0x08000000, META = 0x10000000
var NAMED = {}                 // Qt keys that are one code whatever the modifiers
NAMED[QT.Escape] = ESC; NAMED[QT.Tab] = TAB; NAMED[QT.Backtab] = "\x1b[Z"; NAMED[QT.Home] = HOME; NAMED[QT.End] = END
NAMED[QT.PageUp] = PG_UP; NAMED[QT.PageDown] = PG_DOWN; NAMED[QT.Up] = UP; NAMED[QT.Down] = DOWN

/**
 * A key event as the terminal would send it, or "" for a key with no meaning here (a modifier on its own).
 * @param key Qt's key code (event.key)
 * @param text the text it types (event.text)
 * @param modifiers Qt's modifiers (event.modifiers)
 * @returns the key's code: "\x1b[A" for ↑, "\x02" for Ctrl+B, "\x1bb" for Alt+B, "x" for x
 */
function termKey(key, text, modifiers) {
  var ctrl = (modifiers & CTRL) !== 0, alt = (modifiers & ALT) !== 0, shift = (modifiers & SHIFT) !== 0
  if ((modifiers & META) !== 0) return ""                           // the desktop's own shortcuts
  if (key === QT.Left) return alt ? ALT_LEFT : ctrl ? CTRL_LEFT : LEFT
  if (key === QT.Right) return alt ? ALT_RIGHT : ctrl ? CTRL_RIGHT : RIGHT
  if (key === QT.Backspace) return alt || ctrl ? ALT_BACKSPACE : BACKSPACE
  if (key === QT.Delete) return alt ? ALT_DELETE : DELETE
  if (key === QT.Return || key === QT.Enter) return shift ? SHIFT_ENTER : alt ? ALT_ENTER : ENTER
  if (NAMED[key] !== undefined) return NAMED[key]
  if (ctrl && alt && key === QT.BracketRight) return JUMP_BACK
  if (ctrl) {
    if (key === QT.Minus || key === QT.Underscore) return UNDO
    if (key === QT.BracketRight) return JUMP
    if (shift) return ""                                            // Ctrl+Shift+U is the desktop's Unicode input
    if (key >= 0x41 && key <= 0x5a) return String.fromCharCode(key - 0x40)          // Ctrl+A..Z
    return ""
  }
  var t = String(text || "")
  if (alt) {
    if (t.length === 1 && t >= " ") return ESC + t
    if (key >= 0x20 && key < 0x7f) return ESC + String.fromCharCode(key).toLowerCase()
    return ""
  }
  return printable(t) ? t : ""
}

/** Whether a key types one character (what the menus search with). */
function printable(k) { return k.length === 1 && k >= " " && k !== "\x7f" }

/**
 * Whether a key stops the answer being written: Esc, and Emacs' keyboard-quit Ctrl+G (as in the TUI).
 * @param k the key's code (termKey)
 * @param mode the key mode: "standard", "emacs" or "vim"
 */
function stopKey(k, mode) { return k === ESC || (mode === "emacs" && k === "\x07") }

/**
 * What a key does on an answer (the result phase). Rating writes training data, so Emacs mode, where Ctrl+G is
 * keyboard-quit, rates with Alt+G and Alt+X and takes Ctrl+G as Esc; there Ctrl+N/P move the answer a line (Alt+N is
 * a new conversation in every mode) and Alt+W copies too. The answer scrolls with PgUp/PgDn and Home/End, and with
 * each mode's keys: Emacs Ctrl+V/Alt+V a window, Alt+< Alt+> the ends; Vim Ctrl+F/B a window, Ctrl+D/U half of one,
 * Ctrl+E/Y a line. A letter starts a follow-up question.
 * @param k the key's code (termKey)
 * @param mode the key mode: "standard", "emacs" or "vim"
 * @returns dismiss, new, copy, terminal, good, bad, submit, bar, follow, lineUp, lineDown, pageUp, pageDown, halfUp,
 *   halfDown, top or bottom; "" for a key that does nothing
 */
function resultKey(k, mode) {
  var action = (RESULT_KEYS[mode] || RESULT_KEYS.standard)[k]
  return action || (printable(k) ? "follow" : "")
}

/** resultKey's table for each key mode, { key: action }, made once. */
var RESULT_KEYS = (function () {
  var table = function (pairs) { var t = {}; pairs.forEach(function (p) { t[p[0]] = p[1] }); return t }
  var shared = [[ESC, "dismiss"], ["\x1bn", "new"], ["\x03", "copy"], ["\x14", "terminal"], [ENTER, "submit"], [DOWN, "bar"],
                [PG_UP, "pageUp"], [PG_DOWN, "pageDown"], [HOME, "top"], [END, "bottom"]]
  var rating = [["\x07", "good"], ["\x18", "bad"], ["\x0e", "new"]]
  return {
    standard: table(shared.concat(rating)),
    emacs: table(shared.concat([["\x07", "dismiss"], ["\x1bg", "good"], ["\x1bx", "bad"], ["\x1bw", "copy"], ["\x0e", "lineDown"],
                                ["\x10", "lineUp"], ["\x16", "pageDown"], ["\x1bv", "pageUp"], ["\x1b<", "top"], ["\x1b>", "bottom"]])),
    vim: table(shared.concat(rating, [["\x06", "pageDown"], ["\x02", "pageUp"], ["\x04", "halfDown"], ["\x15", "halfUp"],
                                      ["\x05", "lineDown"], ["\x19", "lineUp"]])),
  }
})()

/**
 * A new editor: empty, INSERT for Vim, with nothing to undo, cut or look back on.
 * @param history the questions asked before, oldest first (kept across questions)
 */
function fresh(history) {
  return { lines: [""], line: 0, col: 0, vim: Engines.freshVim(), undo: [], kills: [], killing: false, yanked: null,
           typing: false, history: (history || []).slice(-MAX_HISTORY), browse: -1, draft: null, jump: 0 }
}

/** The editor's text, lines joined. */
function text(ed) { return ed.lines.join("\n") }

/**
 * The editor holding a text, cursor at its end (a summon's words, a question from history); undo starts again.
 * @param ed the editor
 * @param t the text
 */
function withText(ed, t) {
  var lines = String(t || "").split("\n")
  return assign(ed, { lines: lines, line: lines.length - 1, col: lines[lines.length - 1].length, undo: [], typing: false, browse: -1, draft: null })
}

/**
 * The editor with a question added to its history (↑ brings it back), and emptied for the next.
 * @param ed the editor
 * @param asked the question
 */
function asked(ed, asked) {
  var h = ed.history.slice()
  if (asked && h[h.length - 1] !== asked) h.push(asked)
  return fresh(h)
}

/** A copy of o with the fields of each object after it, later ones winning (the shell's JavaScript has no object
 *  spread). */
function assign(o) { return Object.assign.apply(null, [{}].concat(Array.prototype.slice.call(arguments))) }

/** The cursor's offset in the whole text (the engines' flat). */
function offset(ed) { return Engines.flat(ed).off }

/** The lines and cursor for a text and an offset in it (the engines' unflat). */
var at = Engines.unflat

/**
 * The editor with a new buffer, the old one kept for undo (typing in a row is one step, as in Pi's editor).
 * @param ed the editor
 * @param b the lines and cursor
 * @param typed the change typed one character (joined with the characters typed just before it)
 */
function changed(ed, b, typed) {
  var same = b.lines.join("\n") === text(ed)
  var undo = ed.undo
  if (!same && !(typed && ed.typing)) undo = undo.concat([{ lines: ed.lines, line: ed.line, col: ed.col }]).slice(-MAX_UNDO)
  return assign(ed, { lines: b.lines.length ? b.lines : [""], line: b.line, col: b.col, undo: undo, typing: !!typed && !same,
                      killing: false, yanked: null, browse: same ? ed.browse : -1 })
}

/** One step back (Ctrl+-, Vim's u). */
function undoOnce(ed) {
  if (!ed.undo.length) return ed
  var b = ed.undo[ed.undo.length - 1]
  return assign(ed, { lines: b.lines, line: b.line, col: b.col, undo: ed.undo.slice(0, -1), typing: false, killing: false, yanked: null })
}

/** Whether c is part of a word (letters, digits, _), as the engines decide. */
function wordChar(c) { return !!c && Engines.WORD_CHAR.test(c) }

/** Where the word before off starts (Alt+B, Ctrl+W). */
function wordStart(t, off) {
  while (off > 0 && !wordChar(t[off - 1])) off--
  while (off > 0 && wordChar(t[off - 1])) off--
  return off
}

/** Where the word after off ends (Alt+F, Alt+D). */
function wordEnd(t, off) {
  while (off < t.length && !wordChar(t[off])) off++
  while (off < t.length && wordChar(t[off])) off++
  return off
}

/**
 * The editor with the text between two offsets cut and kept for Ctrl+Y (cuts in a row join into one piece).
 * @param ed the editor
 * @param from the start
 * @param to the end (a cut before the cursor joins before the last piece, one after it after)
 */
function kill(ed, from, to) {
  var t = text(ed)
  if (from === to) return ed
  var piece = t.slice(from, to)
  var kills = ed.kills.slice()
  if (ed.killing && kills.length) kills[kills.length - 1] = from < offset(ed) ? piece + kills[kills.length - 1] : kills[kills.length - 1] + piece
  else kills.push(piece)
  var next = changed(ed, at(t.slice(0, from) + t.slice(to), from))
  return assign(next, { kills: kills.slice(-MAX_KILLS), killing: true })
}

/**
 * A key Pi's editor follows (Standard mode, and whatever the Emacs and Vim engines leave to it).
 * @param ed the editor
 * @param k the key (termKey)
 * @returns { ed, pass, edge }: pass is a key the editor left alone (Enter, Esc, Ctrl+N ...), for the panel; edge is
 *   "down" when ↓ had no line below it and no history to come back from (the panel may give the bar the keyboard)
 */
function baseKey(ed, k) {
  var t = text(ed), off = offset(ed), line = ed.lines[ed.line]
  var to = function(o) { return { ed: assign(ed, at(t, o), { typing: false, killing: false, yanked: null }) } }
  if (ed.jump) {                                                    // the character Ctrl+] waits for
    var back = ed.jump < 0, e = assign(ed, { jump: 0 })
    if (!printable(k)) return { ed: e }
    var found = back ? t.lastIndexOf(k, off - 1) : t.indexOf(k, off + 1)
    return { ed: found < 0 ? e : assign(e, at(t, found)) }
  }
  if (k === JUMP) return { ed: assign(ed, { jump: 1 }) }
  if (k === JUMP_BACK) return { ed: assign(ed, { jump: -1 }) }
  if (k === LEFT || k === "\x02") return to(Math.max(0, off - 1))
  if (k === RIGHT || k === "\x06") return to(Math.min(t.length, off + 1))
  if (k === ALT_LEFT || k === CTRL_LEFT || k === "\x1bb") return to(wordStart(t, off))
  if (k === ALT_RIGHT || k === CTRL_RIGHT || k === "\x1bf") return to(wordEnd(t, off))
  if (k === HOME || k === "\x01") return to(off - ed.col)
  if (k === END || k === "\x05") return to(off - ed.col + line.length)
  if (k === BACKSPACE) return { ed: off ? changed(ed, at(t.slice(0, off - 1) + t.slice(off), off - 1)) : ed }
  if (k === DELETE || k === "\x04") return { ed: off < t.length ? changed(ed, at(t.slice(0, off) + t.slice(off + 1), off)) : ed }
  if (k === "\x17" || k === ALT_BACKSPACE) return { ed: kill(ed, wordStart(t, off), off) }
  if (k === "\x1bd" || k === ALT_DELETE) return { ed: kill(ed, off, wordEnd(t, off)) }
  if (k === "\x15") return { ed: kill(ed, off - ed.col, off) }
  if (k === "\x0b") {                                               // Ctrl+K: to the line's end; at its end, the line break
    var end = off - ed.col + line.length
    return { ed: kill(ed, off, end > off ? end : Math.min(t.length, off + 1)) }
  }
  if (k === "\x19") {                                               // Ctrl+Y: the last piece cut
    if (!ed.kills.length) return { ed: ed }
    var piece = ed.kills[ed.kills.length - 1]
    var y = changed(ed, at(t.slice(0, off) + piece + t.slice(off), off + piece.length))
    return { ed: assign(y, { yanked: { from: off, length: piece.length, index: ed.kills.length - 1 } }) }
  }
  if (k === "\x1by") {                                              // Alt+Y, after Ctrl+Y: the piece before instead
    if (!ed.yanked || ed.kills.length < 2) return { ed: ed }
    var i = (ed.yanked.index - 1 + ed.kills.length) % ed.kills.length, p = ed.kills[i], f = ed.yanked.from
    var swapped = t.slice(0, f) + p + t.slice(f + ed.yanked.length)
    var yp = changed(ed, at(swapped, f + p.length))
    return { ed: assign(yp, { yanked: { from: f, length: p.length, index: i } }) }
  }
  if (k === UNDO) return { ed: undoOnce(ed) }
  if (k === SHIFT_ENTER || k === NEWLINE) return { ed: changed(ed, at(t.slice(0, off) + "\n" + t.slice(off), off + 1)) }
  if (k === UP) {
    if (ed.line > 0) return { ed: assign(ed, { line: ed.line - 1, col: Math.min(ed.col, ed.lines[ed.line - 1].length) }) }
    if (ed.browse + 1 >= ed.history.length) return { ed: ed }
    var b = ed.browse + 1, draft = ed.browse < 0 ? t : ed.draft
    return { ed: assign(withText(ed, ed.history[ed.history.length - 1 - b]), { browse: b, draft: draft, undo: ed.undo }) }
  }
  if (k === DOWN) {
    if (ed.line < ed.lines.length - 1) return { ed: assign(ed, { line: ed.line + 1, col: Math.min(ed.col, ed.lines[ed.line + 1].length) }) }
    if (ed.browse < 0) return { ed: ed, edge: "down" }
    var n = ed.browse - 1
    var shown = n < 0 ? (ed.draft || "") : ed.history[ed.history.length - 1 - n]
    return { ed: assign(withText(ed, shown), { browse: n, draft: n < 0 ? null : ed.draft, undo: ed.undo }) }
  }
  if (printable(k)) return { ed: changed(ed, at(t.slice(0, off) + k + t.slice(off), off + 1), wordChar(k)) }
  return { ed: ed, pass: k }
}

/** Whether ↓ here leaves the question for the Options bar: the last line, and no earlier question being looked at. */
function downToBar(ed) { return ed.line === ed.lines.length - 1 && ed.browse < 0 }

/**
 * Follow one key in the key mode's way, as the TUI's prompt editor does (editor.ts).
 * @param ed the editor
 * @param k the key (termKey)
 * @param mode "standard", "emacs" or "vim"
 * @returns { ed, pass, toBar, cancel }: pass is a key for the panel (Enter sends, Esc closes ...); toBar when the
 *   keyboard goes to the Options bar; cancel for Emacs' keyboard-quit (Ctrl+G), which leaves whatever is being edited
 */
function editKey(ed, k, mode) {
  if (mode === "vim") return vimInput(ed, k)
  if (mode === "emacs") {
    var step = Engines.emacsKey({ lines: ed.lines, line: ed.line, col: ed.col }, k)
    if (step) {
      var e = ed
      if (step.buffer) e = changed(e, step.buffer)
      if (step.undo) e = undoOnce(e)
      if (step.cancel) return { ed: assign(e, { jump: 0 }), cancel: true }
      if (step.send) return editKey(e, step.send, mode)
      return { ed: e }
    }
  }
  if (k === DOWN && downToBar(ed)) return { ed: ed, toBar: true }
  var r = baseKey(ed, k)
  return { ed: r.ed, pass: r.pass }
}

/**
 * A key in Vim mode: through the engine, then to the editor, the bar or the history, as it says (editor.ts vimInput).
 * @param ed the editor
 * @param k the key
 */
function vimInput(ed, k) {
  if (k === DOWN && downToBar(ed)) return { ed: ed, toBar: true }
  var step = Engines.vimKey(ed.vim, { lines: ed.lines, line: ed.line, col: ed.col }, k)
  var e = assign(ed, { vim: step.state })
  var out = { ed: e }
  if (step.buffer) e = changed(e, step.buffer)
  if (step.pass !== undefined) {
    var r = baseKey(e, step.pass)
    e = r.ed
    if (r.pass !== undefined) out.pass = r.pass
  }
  if (step.undo) e = undoOnce(e)
  if (step.redoTo) e = changed(e, step.redoTo)
  if (step.edge === "up") e = baseKey(e, UP).ed
  if (step.edge === "down") {
    if (e.browse >= 0) e = baseKey(e, DOWN).ed
    else if (downToBar(e)) out.toBar = true
  }
  out.ed = e
  var replay = step.replay || []
  for (var i = 0; i < replay.length; i++) {
    var again = vimInput(out.ed, replay[i])
    out.ed = again.ed
  }
  return out
}

/** Vim's mode as the TUI shows it ("-- NORMAL --"), or "" outside Vim mode. */
function modeLabel(ed, mode) { return mode === "vim" ? Engines.modeLabel(ed.vim) : "" }

/** Whether Vim's NORMAL mode is on (the cursor then covers a character). */
function normal(ed, mode) { return mode === "vim" && ed.vim.mode === "normal" }

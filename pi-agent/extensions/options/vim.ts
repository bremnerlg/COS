/**
 * vim: the prompt's Vim keys, as a pure state machine over the prompt's lines and cursor (editor.ts applies what it
 * returns to Pi's editor). It starts in INSERT, where every key goes to Pi's editor as usual; Esc switches to NORMAL.
 *
 * NORMAL:
 *   moves      h l j k, w b e W B E, 0 ^ $, gg G, f F t T with ; and , (each with a count: 3w)
 *   operators  d c y with a move or a text object (dw, c2e, y$, diw, ca", di(, yi{ ...), dd cc yy for lines
 *   edits      x X, r, ~, D C Y, s S, p P, J, u (Pi's undo) and Ctrl+R (redo), . repeats the last change
 *   inserting  i I a A o O
 *   text objects  iw aw iW aW, i" a" i' a' i` a`, i( a( (or b), i[ a[, i{ a{ (or B), i< a<
 * Esc in NORMAL, Enter, and control keys (Ctrl+C, Ctrl+D ...) go to Pi as they are. k on the first line and j on the
 * last line are "edges": editor.ts steps through history there, or moves to the Options bar.
 *
 * The engine is also run by the COS panel on the desktop (cartridges/desktop/panel-keys.mjs makes its copy), whose
 * JavaScript has no Array flat/flatMap/at, String trimStart/trimEnd or the regular expression flag s: this file keeps to
 * what both run.
 *
 * Deletes and yanks go to the engine's own register (p and P paste it), not Pi's kill ring. Pasted text never reaches
 * the engine: editor.ts gives a bracketed paste to Pi's editor in every mode.
 */

/** The prompt as the engine sees it: its lines and the cursor (col counts UTF-16 units, as Pi's editor does). */
export type Buffer = { lines: string[]; line: number; col: number };
/** What the engine keeps between keys. */
export type VimState = {
  mode: "insert" | "normal";
  pending: string;                                  // the keys of a command not finished yet ("2d", "f", "ci")
  register: { text: string; linewise: boolean };
  lastFind?: { cmd: string; ch: string };           // the last f F t T, for ; and ,
  lastChange: string[];                             // the keys of the last change, for .
  recording?: string[];                             // the keys of the change being made (through its insert)
  redo: Buffer[];                                   // buffers u took back, for Ctrl+R
};
/** What a key does: the new state, and at most one of a new buffer, a key for Pi's editor, undo/redo, an edge or keys
 *  to run again (.). */
export type Step = {
  state: VimState;
  buffer?: Buffer;
  pass?: string;
  undo?: boolean;
  redoTo?: Buffer;
  edge?: "up" | "down";
  replay?: string[];
};

/** Keys as the terminal sends them. */
const ESC = "\x1b", CTRL_R = "\x12";
/** The keys that leave NORMAL for INSERT. */
const INSERTS = new Set(["i", "I", "a", "A", "o", "O"]);
/** Commands that change the prompt (recorded for .). */
const CHANGES = new Set(["x", "X", "r", "~", "D", "C", "s", "S", "p", "P", "J", "d", "c", ...INSERTS]);
/** Bracket pairs a text object can name. */
const PAIRS: Record<string, [string, string]> = { "(": ["(", ")"], ")": ["(", ")"], b: ["(", ")"], "[": ["[", "]"], "]": ["[", "]"],
  "{": ["{", "}"], "}": ["{", "}"], B: ["{", "}"], "<": ["<", ">"], ">": ["<", ">"] };
const QUOTES = new Set(['"', "'", "`"]);

/** The engine's first state: INSERT, nothing pending. */
export function freshVim(): VimState {
  return { mode: "insert", pending: "", register: { text: "", linewise: false }, lastChange: [], redo: [] };
}

/** The buffer as one text (lines joined by \n) and the cursor's offset in it. */
function flat(b: Buffer): { text: string; off: number } {
  let off = 0;
  for (let i = 0; i < b.line; i++) off += b.lines[i].length + 1;
  return { text: b.lines.join("\n"), off: off + b.col };
}

/** The buffer a text and an offset in it make. */
function unflat(text: string, off: number): Buffer {
  const lines = text.split("\n");
  let line = 0, rest = Math.max(0, Math.min(off, text.length));
  while (line < lines.length - 1 && rest > lines[line].length) { rest -= lines[line].length + 1; line++; }
  return { lines, line, col: rest };
}

/** The cursor NORMAL allows: on a character of the line (the last one at most), 0 on an empty line. */
function normalCol(b: Buffer): Buffer {
  const len = b.lines[b.line]?.length ?? 0;
  return { ...b, col: Math.max(0, Math.min(b.col, len - 1)) };
}

/** 0 for blanks, 1 for word characters, 2 for other characters; big: every non-blank is 1 (WORD). */
function kind(ch: string | undefined, big: boolean): number {
  if (ch === undefined || /\s/.test(ch)) return 0;
  if (big) return 1;
  return /[\p{L}\p{N}_]/u.test(ch) ? 1 : 2;
}

/** Where w (or W) lands from off. */
function wordForward(t: string, off: number, big: boolean): number {
  let i = off;
  const k = kind(t[i], big);
  if (k) while (i < t.length && kind(t[i], big) === k) i++;
  while (i < t.length && kind(t[i], big) === 0) i++;
  return i;
}

/** Where e (or E) lands from off: the last character of this word or the next. */
function wordEnd(t: string, off: number, big: boolean): number {
  let i = off + 1;
  while (i < t.length && kind(t[i], big) === 0) i++;
  const k = kind(t[i], big);
  while (i + 1 < t.length && kind(t[i + 1], big) === k && k) i++;
  return Math.min(i, Math.max(0, t.length - 1));
}

/** Where b (or B) lands from off: the start of this word or the one before. */
function wordBack(t: string, off: number, big: boolean): number {
  let i = off - 1;
  while (i > 0 && kind(t[i], big) === 0) i--;
  const k = kind(t[i], big);
  while (i > 0 && kind(t[i - 1], big) === k && k) i--;
  return Math.max(0, i);
}

/** The first non-blank column of a line. */
const firstNonBlank = (s: string) => Math.max(0, s.search(/\S|$/));

/** A move's target: a buffer position, whether the character there is included (e, $, f, t) and whether it moves by
 *  lines (j, k, gg, G). null when it cannot move (a character not found). */
type Target = { at: Buffer; inclusive: boolean; linewise: boolean } | null;

/**
 * Where a move goes from b.
 * @param b the buffer
 * @param key the move's key ("w", "gg", "f")
 * @param count how many times (1 when none was typed)
 * @param ch the character f, F, t and T look for
 * @param forOperator the move follows d, c or y (cw then acts as ce, and w stops at the end of the line)
 * @returns the target, or null
 */
function motion(b: Buffer, key: string, count: number, ch = "", forOperator = false): Target {
  const line = b.lines[b.line];
  const { text, off } = flat(b);
  const at = (o: number) => unflat(text, o);
  switch (key) {
    case "h": return { at: { ...b, col: Math.max(0, b.col - count) }, inclusive: false, linewise: false };
    case "l": return { at: { ...b, col: Math.min(forOperator ? line.length : Math.max(0, line.length - 1), b.col + count) }, inclusive: false, linewise: false };
    case "j": case "k": {
      const to = key === "j" ? Math.min(b.lines.length - 1, b.line + count) : Math.max(0, b.line - count);
      return { at: { ...b, line: to, col: Math.min(b.col, b.lines[to].length) }, inclusive: false, linewise: true };
    }
    case "0": return { at: { ...b, col: 0 }, inclusive: false, linewise: false };
    case "^": return { at: { ...b, col: firstNonBlank(line) }, inclusive: false, linewise: false };
    case "$": {
      const to = Math.min(b.lines.length - 1, b.line + count - 1);
      return { at: { ...b, line: to, col: Math.max(0, b.lines[to].length - 1) }, inclusive: true, linewise: false };
    }
    case "gg": case "G": {
      const to = key === "G" && count === 0 ? b.lines.length - 1 : Math.min(b.lines.length - 1, Math.max(0, (count || 1) - 1));
      return { at: { ...b, line: to, col: firstNonBlank(b.lines[to]) }, inclusive: false, linewise: true };
    }
    case "w": case "W": {
      const big = key === "W";
      if (forOperator && kind(text[off], big) !== 0) {
        // dw: up to the next word, never past the end of the line
        let o = off;
        for (let i = 0; i < count; i++) o = wordForward(text, o, big);
        const lineEnd = off - b.col + line.length;
        return { at: at(Math.min(o, lineEnd)), inclusive: false, linewise: false };
      }
      let o = off;
      for (let i = 0; i < count; i++) o = wordForward(text, o, big);
      return { at: at(o), inclusive: false, linewise: false };
    }
    case "e": case "E": {
      let o = off;
      for (let i = 0; i < count; i++) o = wordEnd(text, o, key === "E");
      return { at: at(o), inclusive: true, linewise: false };
    }
    case "b": case "B": {
      let o = off;
      for (let i = 0; i < count; i++) o = wordBack(text, o, key === "B");
      return { at: at(o), inclusive: false, linewise: false };
    }
    case "f": case "t": case "F": case "T": {
      let c = b.col;
      for (let i = 0; i < count; i++) {
        const from = key === "f" || key === "t" ? line.indexOf(ch, c + 1) : c > 0 ? line.lastIndexOf(ch, c - 1) : -1;
        if (from < 0) return null;
        c = from;
      }
      if (key === "t") c -= 1;
      if (key === "T") c += 1;
      return { at: { ...b, col: c }, inclusive: key === "f" || key === "t", linewise: false };
    }
  }
  return null;
}

/**
 * The range a text object covers around the cursor, as offsets [start, end) in the flat text, or null.
 * @param b the buffer
 * @param inner i (inside) rather than a (around)
 * @param obj the object's key: w W " ' ` ( ) b [ ] { } B < >
 */
function textObject(b: Buffer, inner: boolean, obj: string): [number, number] | null {
  const { text, off } = flat(b);
  if (obj === "w" || obj === "W") {
    const big = obj === "W";
    const k = kind(text[off], big);
    let s = off, e = off;
    while (s > 0 && kind(text[s - 1], big) === k && text[s - 1] !== "\n") s--;
    while (e < text.length && kind(text[e], big) === k && text[e] !== "\n") e++;
    if (!inner) {
      let e2 = e;
      while (e2 < text.length && text[e2] !== "\n" && kind(text[e2], big) === 0) e2++;
      if (e2 > e) e = e2;
      else while (s > 0 && text[s - 1] !== "\n" && kind(text[s - 1], big) === 0) s--;
    }
    return [s, e];
  }
  if (QUOTES.has(obj)) {
    const lineStart = off - b.col, line = b.lines[b.line];
    const before = line.lastIndexOf(obj, b.col - (line[b.col] === obj ? 0 : 1));
    let open = before, close: number;
    if (line[b.col] === obj) {
      // on a quote: the pair it opens when an odd number of quotes come before it, else the one it closes
      const n = (line.slice(0, b.col).match(new RegExp(obj === "`" ? "`" : obj, "g")) ?? []).length;
      open = n % 2 === 0 ? b.col : line.lastIndexOf(obj, b.col - 1);
    }
    if (open < 0) { open = line.indexOf(obj, b.col); if (open < 0) return null; }
    close = line.indexOf(obj, open + 1);
    if (close < 0) return null;
    return inner ? [lineStart + open + 1, lineStart + close] : [lineStart + open, lineStart + close + 1];
  }
  const pair = PAIRS[obj];
  if (!pair) return null;
  const [o, c] = pair;
  let depth = 0, s = -1;
  for (let i = text[off] === c ? off - 1 : off; i >= 0; i--) {
    if (text[i] === c && i !== off) depth++;
    else if (text[i] === o) { if (depth === 0) { s = i; break; } depth--; }
  }
  if (s < 0) return null;
  depth = 0;
  let e = -1;
  for (let i = s + 1; i < text.length; i++) {
    if (text[i] === o) depth++;
    else if (text[i] === c) { if (depth === 0) { e = i; break; } depth--; }
  }
  if (e < 0) return null;
  return inner ? [s + 1, e] : [s, e + 1];
}

/** How a finished command reads: its count, operator, the operator's count, and the move or command with its
 *  character. */
type Parsed = { count: number; op: string; key: string; ch: string; obj?: { inner: boolean; key: string } };

/**
 * Read the keys typed so far as a command.
 * @param keys the pending keys and the new one
 * @returns the command, "more" when it is not finished, or "bad" for keys that make no command
 */
function parse(keys: string): Parsed | "more" | "bad" {
  const m = /^([1-9]\d*)?([dcy])?([1-9]\d*)?([\s\S]*)$/.exec(keys)!;
  const count = (Number(m[1] || 1)) * (Number(m[3] || 1));
  const counted = !!(m[1] || m[3]);
  const op = m[2] ?? "";
  const rest = m[4];
  if (!rest) return "more";
  if (op && rest === op) return { count, op, key: op + op, ch: "" };          // dd cc yy
  if (op && (rest[0] === "i" || rest[0] === "a")) {
    if (rest.length === 1) return "more";
    return rest.length === 2 ? { count, op, key: "obj", ch: "", obj: { inner: rest[0] === "i", key: rest[1] } } : "bad";
  }
  if ("fFtTr".includes(rest[0])) {
    if (rest[0] === "r" && op) return "bad";
    return rest.length === 1 ? "more" : rest.length === 2 ? { count, op, key: rest[0], ch: rest[1] } : "bad";
  }
  if (rest === "g") return "more";
  if (rest === "gg") return { count: counted ? count : 1, op, key: "gg", ch: "" };
  if (rest === "G") return { count: counted ? count : 0, op, key: "G", ch: "" };
  if (rest.length !== 1) return "bad";
  return { count, op, key: rest, ch: "" };
}

/**
 * Follow one key.
 * @param state the engine's state
 * @param b the prompt's lines and cursor
 * @param key the key as the terminal sent it
 * @returns what the key does
 */
export function vimKey(state: VimState, b: Buffer, key: string): Step {
  const s: VimState = { ...state };
  // INSERT: every key goes to Pi's editor; Esc back to NORMAL (the cursor steps back onto the last character typed)
  if (s.mode === "insert") {
    if (key === ESC) {
      s.mode = "normal";
      if (s.recording) { s.lastChange = [...s.recording, ESC]; s.recording = undefined; }
      return { state: s, buffer: normalCol({ ...b, col: Math.max(0, b.col - 1) }) };
    }
    if (s.recording) s.recording = [...s.recording, key];
    return { state: s, pass: key };
  }
  // NORMAL: keys that are not a single printable character go to Pi (Enter submits, Esc interrupts, Ctrl+C clears)
  if (key === CTRL_R && !s.pending) {
    const to = s.redo[s.redo.length - 1];
    return to ? { state: { ...s, redo: s.redo.slice(0, -1) }, redoTo: to } : { state: s };
  }
  if (key === ESC && s.pending) return { state: { ...s, pending: "" } };      // Esc drops a command half typed
  if (key.length !== 1 || key < " ") {
    s.pending = "";
    return { state: s, pass: key };
  }
  const keys = s.pending + key;
  const p = parse(keys);
  if (p === "more") return { state: { ...s, pending: keys } };
  s.pending = "";
  if (p === "bad") return { state: s };
  const record = (st: VimState) => (CHANGES.has(p.op || p.key) && p.key !== "." ? { ...st, lastChange: [...keys] } : st);
  const yank = (text: string, linewise: boolean) => { s.register = { text, linewise }; };
  const { text, off } = flat(b);
  const line = b.lines[b.line];
  const n = p.count;

  // . u and the inserts
  if (p.key === "." && !p.op) return { state: s, replay: Array.from({ length: n }, () => s.lastChange).reduce((all, keys) => all.concat(keys), [] as string[]) };
  if (p.key === "u" && !p.op) return { state: { ...s, redo: [...s.redo, b] }, undo: true };
  if (INSERTS.has(p.key) && !p.op) {
    const into = (nb: Buffer): Step => ({ state: { ...s, mode: "insert", redo: [], recording: [...keys] }, buffer: nb });
    switch (p.key) {
      case "i": return into(b);
      case "I": return into({ ...b, col: firstNonBlank(line) });
      case "a": return into({ ...b, col: Math.min(line.length, b.col + (line.length ? 1 : 0)) });
      case "A": return into({ ...b, col: line.length });
      case "o": { const lines = [...b.lines]; lines.splice(b.line + 1, 0, ""); return into({ lines, line: b.line + 1, col: 0 }); }
      case "O": { const lines = [...b.lines]; lines.splice(b.line, 0, ""); return into({ lines, line: b.line, col: 0 }); }
    }
  }
  // edits of their own
  const edited = (nb: Buffer, st: VimState = s): Step => ({ state: record({ ...st, redo: [] }), buffer: normalCol(nb) });
  switch (p.op ? "" : p.key) {
    case "x": case "X": {
      if (!line.length) return { state: s };
      const from = p.key === "x" ? b.col : Math.max(0, b.col - n), to = p.key === "x" ? Math.min(line.length, b.col + n) : b.col;
      if (from === to) return { state: s };
      yank(line.slice(from, to), false);
      const lines = [...b.lines]; lines[b.line] = line.slice(0, from) + line.slice(to);
      return edited({ lines, line: b.line, col: from });
    }
    case "r": {
      if (b.col + n > line.length) return { state: s };
      const lines = [...b.lines]; lines[b.line] = line.slice(0, b.col) + p.ch.repeat(n) + line.slice(b.col + n);
      return edited({ lines, line: b.line, col: b.col + n - 1 });
    }
    case "~": {
      const to = Math.min(line.length, b.col + n);
      const swapped = [...line.slice(b.col, to)].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
      const lines = [...b.lines]; lines[b.line] = line.slice(0, b.col) + swapped + line.slice(to);
      return edited({ lines, line: b.line, col: to });
    }
    case "J": {
      const joins = Math.max(1, n - 1);
      if (b.line >= b.lines.length - 1) return { state: s };
      const lines = [...b.lines];
      let col = 0;
      for (let i = 0; i < joins && b.line + 1 < lines.length; i++) {
        const next = lines[b.line + 1].replace(/^\s+/, "");
        col = lines[b.line].length;
        lines[b.line] = lines[b.line] + (next && lines[b.line] ? " " : "") + next;
        lines.splice(b.line + 1, 1);
      }
      return edited({ lines, line: b.line, col });
    }
    case "p": case "P": {
      const reg = s.register;
      if (!reg.text) return { state: s };
      const piece = reg.text.repeat(reg.linewise ? 1 : n);
      if (reg.linewise) {
        const lines = [...b.lines];
        const at = p.key === "p" ? b.line + 1 : b.line;
        const added = Array.from({ length: n }, () => piece.split("\n")).reduce((all, part) => all.concat(part), [] as string[]);
        lines.splice(at, 0, ...added);
        return edited({ lines, line: at, col: firstNonBlank(added[0]) });
      }
      const at = p.key === "p" && line.length ? off + 1 : off;
      const t = text.slice(0, at) + piece + text.slice(at);
      return edited(unflat(t, at + piece.length - 1));
    }
    case "D": return runOp(s, b, { count: n, op: "d", key: "$", ch: "" }, keys);
    case "C": return runOp(s, b, { count: n, op: "c", key: "$", ch: "" }, keys);
    case "Y": return runOp(s, b, { count: n, op: "y", key: "yy", ch: "" }, keys);
    case "s": return runOp(s, b, { count: n, op: "c", key: "l", ch: "" }, keys);
    case "S": return runOp(s, b, { count: n, op: "c", key: "cc", ch: "" }, keys);
  }
  if (p.op) return runOp(s, b, p, keys);
  // a move
  if (p.key === ";" || p.key === ",") {
    if (!s.lastFind) return { state: s };
    const flip: Record<string, string> = { f: "F", F: "f", t: "T", T: "t" };
    const cmd = p.key === ";" ? s.lastFind.cmd : flip[s.lastFind.cmd];
    const t = motion(b, cmd, n, s.lastFind.ch);
    return t ? { state: s, buffer: normalCol(t.at) } : { state: s };
  }
  if ((p.key === "j" && b.line + n > b.lines.length - 1 && b.line === b.lines.length - 1) || (p.key === "k" && b.line === 0)) {
    return { state: s, edge: p.key === "j" ? "down" : "up" };
  }
  const t = motion(b, p.key, p.key === "G" || p.key === "gg" ? p.count : n, p.ch);
  if ("fFtT".includes(p.key) && p.ch) s.lastFind = { cmd: p.key, ch: p.ch };
  if (!t) return { state: s };
  return { state: s, buffer: normalCol(t.at) };
}

/**
 * Run an operator (d, c or y) over a move, a text object or whole lines.
 * @param state the engine's state (pending already cleared)
 * @param b the buffer
 * @param p the command read
 * @param keys the keys that made it (recorded for .)
 * @returns what it does
 */
function runOp(state: VimState, b: Buffer, p: Parsed, keys: string): Step {
  const s: VimState = { ...state, pending: "", redo: [] };
  const { text, off } = flat(b);
  let start: number, end: number, linewise = false, l1 = b.line, l2 = b.line;
  if (p.key === p.op + p.op) {
    linewise = true; l2 = Math.min(b.lines.length - 1, b.line + p.count - 1);
  } else if (p.key === "obj" && p.obj) {
    const r = textObject(b, p.obj.inner, p.obj.key);
    if (!r) return { state };
    [start, end] = r;
  } else {
    // cw on a word changes to its end, as ce does (the space after it stays)
    const onWord = kind(text[off], p.key === "W") !== 0;
    const key = p.op === "c" && onWord && (p.key === "w" || p.key === "W") ? (p.key === "w" ? "e" : "E") : p.key;
    const t = motion(b, key, p.count, p.ch, true);
    if ("fFtT".includes(p.key) && p.ch) s.lastFind = { cmd: p.key, ch: p.ch };
    if (!t) return { state };
    if (t.linewise) { linewise = true; l1 = Math.min(b.line, t.at.line); l2 = Math.max(b.line, t.at.line); }
    else {
      const to = flat(t.at).off;
      start = Math.min(off, to); end = Math.max(off, to) + (t.inclusive ? 1 : 0);
    }
  }
  const change = p.op !== "y";
  const rec = change ? { lastChange: [...keys] } : {};
  if (linewise) {
    const cut = b.lines.slice(l1, l2 + 1);
    s.register = { text: cut.join("\n"), linewise: true };
    if (p.op === "y") return { state: s, buffer: normalCol({ ...b, line: l1 }) };
    const lines = [...b.lines];
    if (p.op === "c") {
      lines.splice(l1, cut.length, "");
      return { state: { ...s, ...rec, mode: "insert", recording: [...keys] }, buffer: { lines, line: l1, col: 0 } };
    }
    lines.splice(l1, cut.length);
    if (!lines.length) lines.push("");
    const line = Math.min(l1, lines.length - 1);
    return { state: { ...s, ...rec }, buffer: { lines, line, col: firstNonBlank(lines[line]) } };
  }
  end = Math.min(end!, text.length);
  s.register = { text: text.slice(start!, end), linewise: false };
  if (p.op === "y") return { state: s, buffer: normalCol(unflat(text, start!)) };
  const t = text.slice(0, start!) + text.slice(end);
  if (p.op === "c") return { state: { ...s, ...rec, mode: "insert", recording: [...keys] }, buffer: unflat(t, start!) };
  return { state: { ...s, ...rec }, buffer: normalCol(unflat(t, start!)) };
}

/** The label the prompt's border shows for a mode. */
export function modeLabel(state: VimState): string {
  return state.mode === "normal" ? " -- NORMAL -- " : " -- INSERT -- ";
}

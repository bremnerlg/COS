/**
 * emacs: the prompt's Emacs keys beyond the readline ones Pi's editor has already (Ctrl+A/E/B/F/K/U/W/Y, Alt+B/F/D/Y):
 *   Ctrl+P / Ctrl+N     a line up / down, then through history (as ↑ ↓; Alt+M cycles models in this mode)
 *   Ctrl+T              swap the two characters at the cursor (Alt+H shows or hides thinking in this mode)
 *   Alt+T               swap the word before the cursor with the next one
 *   Alt+U / Alt+L / Alt+C   upper-case, lower-case or capitalize the word from the cursor
 *   Ctrl+_              undo (Pi's undo)
 *   Alt+< / Alt+>       the start / end of the whole prompt
 *   Ctrl+G              keyboard-quit: close the completion menu, or stop the reply being written (Alt+E opens the
 *                       external editor in this mode)
 * A pure function of the prompt's lines and cursor, like vim.ts; editor.ts applies what it returns.
 */
import { matchesKey } from "@earendil-works/pi-tui";
import type { Buffer } from "./vim.ts";

/** What a key does: a new buffer, a key to give Pi's editor in its place, undo, or nothing of this module's. */
export type EmacsStep = { buffer?: Buffer; send?: string; undo?: boolean; cancel?: boolean } | undefined;

/** Keys as the terminal sends them. */
const UP = "\x1b[A", DOWN = "\x1b[B", CTRL_UNDERSCORE = "\x1f";
/** A word character. */
const WORD = /[\p{L}\p{N}_]/u;

/** The span [start, end) of the word at or after col in s, or null when none follows. */
function wordAfter(s: string, col: number): [number, number] | null {
  let i = col;
  while (i < s.length && !WORD.test(s[i])) i++;
  if (i >= s.length) return null;
  let e = i;
  while (e < s.length && WORD.test(s[e])) e++;
  return [i, e];
}

/** The span [start, end) of the word before col in s (the one the cursor is in or just after), or null. */
function wordBefore(s: string, col: number): [number, number] | null {
  let e = col;
  while (e > 0 && !WORD.test(s[e - 1])) e--;
  if (e === 0) return null;
  let i = e;
  while (i > 0 && WORD.test(s[i - 1])) i--;
  return [i, e];
}

/**
 * Follow one key of Emacs' own.
 * @param b the prompt's lines and cursor
 * @param key the key as the terminal sent it
 * @returns what it does, or undefined for a key this module leaves to Pi's editor
 */
export function emacsKey(b: Buffer, key: string): EmacsStep {
  const line = b.lines[b.line];
  const withLine = (text: string, col: number): Buffer => {
    const lines = [...b.lines];
    lines[b.line] = text;
    return { lines, line: b.line, col };
  };
  if (matchesKey(key, "ctrl+p")) return { send: UP };
  if (matchesKey(key, "ctrl+n")) return { send: DOWN };
  if (key === CTRL_UNDERSCORE || matchesKey(key, "ctrl+_")) return { undo: true };
  if (matchesKey(key, "ctrl+g")) return { cancel: true };
  if (key === "\x1b<" || matchesKey(key, "alt+<")) return { buffer: { lines: b.lines, line: 0, col: 0 } };
  if (key === "\x1b>" || matchesKey(key, "alt+>")) {
    const last = b.lines.length - 1;
    return { buffer: { lines: b.lines, line: last, col: b.lines[last].length } };
  }
  if (matchesKey(key, "ctrl+t")) {
    if (line.length < 2 || b.col === 0) return {};
    const c = b.col >= line.length ? line.length - 1 : b.col;      // at the end of the line: the last two characters
    return { buffer: withLine(line.slice(0, c - 1) + line[c] + line[c - 1] + line.slice(c + 1), c + 1) };
  }
  if (matchesKey(key, "alt+t")) {
    const first = wordBefore(line, wordAfter(line, b.col)?.[0] ?? b.col);
    const second = first ? wordAfter(line, first[1]) : null;
    if (!first || !second) return {};
    const [a1, a2] = first, [b1, b2] = second;
    const text = line.slice(0, a1) + line.slice(b1, b2) + line.slice(a2, b1) + line.slice(a1, a2) + line.slice(b2);
    return { buffer: withLine(text, b2) };
  }
  for (const [k, f] of [["alt+u", (w: string) => w.toUpperCase()], ["alt+l", (w: string) => w.toLowerCase()],
    ["alt+c", (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()]] as const) {
    if (!matchesKey(key, k)) continue;
    const w = wordAfter(line, b.col);
    if (!w) return {};
    const from = Math.max(w[0], b.col);                             // from the cursor when it is inside the word, as Emacs does
    return { buffer: withLine(line.slice(0, from) + f(line.slice(from, w[1])) + line.slice(w[1]), w[1]) };
  }
  return undefined;
}

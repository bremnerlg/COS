/**
 * pikeys: Pi's own dialogs (its model picker, /settings, /resume ...) in the Emacs and Vim key modes. Their lists move
 * with Pi's key bindings tui.select.up and tui.select.down, so those get Ctrl+P and Ctrl+N as well, in COS's Pi folder's
 * keybindings.json (the person's own bindings there are kept). In Emacs mode the prompt takes Ctrl+P (a line up),
 * Ctrl+T (transpose) and Ctrl+G (keyboard-quit) before Pi sees them, so the Pi actions on those keys get a second one:
 * Alt+M and Shift+Alt+M cycle models, Alt+H shows or hides thinking, Alt+E opens the external editor. What COS added
 * is recorded in ADDED_FILE, so going back to Standard keys removes only those. The search boxes of Pi's dialogs keep taking letters, so j and k are not
 * added; COS's own menus (menu.ts) have every key of each mode.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { KeyMode } from "./menu.ts";

/** Pi's key bindings file in COS's Pi folder. */
export const KEYS_FILE = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".local/share/cos/agent"), "keybindings.json");
/** What COS added to it: { binding: [keys] }. */
export const ADDED_FILE = process.env.COS_KEYS_ADDED_FILE || join(homedir(), ".config/cos/keys-added.json");
/** The keys each mode adds to Pi's bindings, and the bindings' own defaults (Pi's TUI_KEYBINDINGS). */
export const EXTRA: Record<KeyMode, Record<string, string[]>> = {
  standard: {},
  emacs: {
    "tui.select.up": ["ctrl+p"], "tui.select.down": ["ctrl+n"],
    "app.model.cycleForward": ["alt+m"], "app.model.cycleBackward": ["shift+alt+m"], "app.thinking.toggle": ["alt+h"],
    "app.editor.external": ["alt+e"],
  },
  vim: { "tui.select.up": ["ctrl+p"], "tui.select.down": ["ctrl+n"] },
};
const DEFAULTS: Record<string, string[]> = {
  "tui.select.up": ["up"], "tui.select.down": ["down"], "app.model.cycleForward": ["ctrl+p"],
  "app.model.cycleBackward": ["shift+ctrl+p"], "app.thinking.toggle": ["ctrl+t"], "app.editor.external": ["ctrl+g"],
};

/** A JSON object file's content, or {} when it is missing or broken. */
function readObject(file: string): Record<string, unknown> {
  try { const v = JSON.parse(readFileSync(file, "utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

/** Write a JSON file whole, through a temporary file; an empty object removes the file. */
function writeObject(file: string, value: Record<string, unknown>): void {
  if (!Object.keys(value).length) { try { unlinkSync(file); } catch { /* not there */ } return; }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

/** A binding's keys as a list. */
const keysOf = (v: unknown, fallback: string[]): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : [...fallback]);

/**
 * Make Pi's bindings match a key mode: take out the keys COS added for another mode, add this mode's.
 * @param mode the key mode
 * @param keysFile Pi's key bindings file
 * @param addedFile the record of what COS added
 * @returns whether Pi's file changed (Pi then has to reload it)
 */
export function applyPiKeys(mode: KeyMode, keysFile = KEYS_FILE, addedFile = ADDED_FILE): boolean {
  const before = readObject(keysFile);
  const added = readObject(addedFile) as Record<string, string[]>;
  const want = EXTRA[mode] ?? {};
  const next: Record<string, unknown> = { ...before };
  const nowAdded: Record<string, string[]> = {};
  for (const binding of new Set([...Object.keys(added), ...Object.keys(want)])) {
    const fallback = DEFAULTS[binding] ?? [];
    const mine = new Set(keysOf(added[binding], []));
    // the person's own keys: the file's, without the ones COS put there
    const own = keysOf(before[binding], fallback).filter((k) => !mine.has(k));
    const extra = (want[binding] ?? []).filter((k) => !own.includes(k));
    const keys = [...own, ...extra];
    if (extra.length) nowAdded[binding] = extra;
    // back to Pi's default: no line in the file, unless the person wrote that line themselves
    const theirs = binding in before && !mine.size;
    if (keys.join("\n") === fallback.join("\n") && !theirs) delete next[binding];
    else next[binding] = keys;
  }
  writeObject(addedFile, nowAdded);
  const changed = JSON.stringify(next) !== JSON.stringify(before);
  if (changed) writeObject(keysFile, next);
  return changed;
}

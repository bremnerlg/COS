/**
 * bar: the Options bar, one row under the prompt: the Options button, then chips that show current settings (the
 * assistant and its mode, the sources on), each opening its own page.
 *
 *    ⚙ Options   Skynet · auto   Sources 12/14                                   ↓ to choose
 *
 * The prompt keeps the keyboard: ↓ on its last line (editor.ts) focuses the bar, and while it is focused the editor
 * hands each key to barKey(): ← → choose an entry, Enter opens it, ↑ or Esc goes back to the prompt, and any other key
 * goes back to the prompt and is typed there. The bar is state (BarState) shared by the editor and the widget, so
 * both draw from it.
 */
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { KeyMode } from "./menu.ts";

/** One entry of the bar: its text (asked each time it is drawn) and what Enter does. */
export type Entry = { id: string; text: () => string; open: () => void };
/** The bar's state: its entries, whether it has the keyboard, which entry is chosen, and the hint shown. */
export type BarState = { entries: () => Entry[]; focused: boolean; index: number; hint: () => string; redraw: () => void };
/** What a key on the focused bar did: stayed on the bar, left it, or left it and the key is for the prompt. */
export type BarResult = "stay" | "leave" | "type";
/** The bar's words. */
export const WORDS = { focusedHint: "←→ choose · Enter open · ↑ back", separator: "   " };
/** The parts of Pi's theme the bar uses. */
type Theme = { fg: (color: string, text: string) => string; bold: (text: string) => string; inverse?: (text: string) => string };

/**
 * Follow a key while the bar has the keyboard.
 * @param bar the bar's state (index and focus change)
 * @param data the key as the terminal sent it
 * @param mode the key mode: vim adds h and l to choose, k to go back and j to stay, Space to open; emacs adds Ctrl+B
 *   and Ctrl+F to choose, Ctrl+P and Ctrl+G to go back and Ctrl+N to stay (the prompt's own keys would leave the bar)
 * @returns what became of the key
 */
export function barKey(bar: BarState, data: string, mode: KeyMode = "standard"): BarResult {
  const n = bar.entries().length;
  const vim = mode === "vim", emacs = mode === "emacs";
  bar.index = Math.min(bar.index, n - 1);                    // a chip may have gone (a download finished)
  if (matchesKey(data, "left") || (vim && data === "h") || (emacs && matchesKey(data, "ctrl+b"))) { bar.index = (bar.index - 1 + n) % n; return "stay"; }
  if (matchesKey(data, "right") || (vim && data === "l") || (emacs && matchesKey(data, "ctrl+f")) || matchesKey(data, "tab")) {
    bar.index = (bar.index + 1) % n;
    return "stay";
  }
  if (matchesKey(data, "enter") || (vim && data === " ")) {
    bar.focused = false;
    bar.entries()[bar.index]?.open();
    return "leave";
  }
  if (matchesKey(data, "up") || matchesKey(data, "escape") || (vim && data === "k") || (emacs && (matchesKey(data, "ctrl+p") || matchesKey(data, "ctrl+g")))) {
    bar.focused = false;
    return "leave";
  }
  if (matchesKey(data, "down") || (vim && data === "j") || (emacs && matchesKey(data, "ctrl+n"))) return "stay";
  bar.focused = false;
  return "type";
}

/**
 * The bar's one line.
 * @param bar the bar's state
 * @param theme Pi's theme
 * @param width the columns to draw in
 * @returns the line, no wider than width
 */
export function barLine(bar: BarState, theme: Theme, width: number): string {
  const entries = bar.entries();
  const parts = entries.map((e, i) => {
    const text = e.text();
    if (bar.focused && i === bar.index) return theme.inverse ? theme.inverse(theme.fg("accent", ` ${text} `)) : theme.fg("accent", `[${text}]`);
    return i === 0 ? theme.fg("accent", ` ${text} `) : theme.fg("muted", ` ${text} `);
  });
  const left = " " + parts.join(WORDS.separator.slice(1));
  const hint = bar.focused ? WORDS.focusedHint : bar.hint();
  const room = width - visibleWidth(left) - visibleWidth(hint) - 1;
  const line = hint && room > 0 ? left + " ".repeat(room) + theme.fg("dim", hint) : left;
  return truncateToWidth(line, width);
}

/**
 * The bar as a Pi widget (ctx.ui.setWidget with placement belowEditor).
 * @param bar the bar's state
 * @param theme Pi's theme
 * @returns the component
 */
export function barWidget(bar: BarState, theme: Theme) {
  return {
    /** The bar's line. */
    render: (width: number): string[] => [barLine(bar, theme, width)],
    /** Nothing cached. */
    invalidate: () => undefined,
  };
}

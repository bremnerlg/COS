/**
 * training pager: the review's dialog in the terminal. A proposal (what COS understood, its rule and every example in
 * full) can be longer than the screen; Pi's select dialog shows it as its title and cuts it off at the bottom of the
 * screen, options included. This dialog keeps the question and its choices on screen under a window of the text that
 * scrolls: PgUp/PgDn, Shift+Up/Down, Home/End and the mouse wheel move the text, Up/Down pick a choice, Enter takes it,
 * Esc stops. index.ts passes askInPager to wire() (logic.ts), which uses it in Pi's terminal UI and the plain select
 * elsewhere.
 */
import { CURSOR_MARKER, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Rows left to the rest of Pi's screen below and above the dialog: the transcript's one row, the footer's three
 *  (folder, usage, statuses), the voice conversation's line and a spare one. */
export const SCREEN_RESERVE = 6;
/** The fewest rows of text the dialog shows, however small the terminal. */
export const MIN_TEXT_ROWS = 3;
/** Rows a Shift+Up/Down or one wheel step moves the text. */
export const LINE_STEP = 1;
/** Columns of padding on each side of the text, as Pi's dialogs have. */
const PAD = 1;
/** Pi's key bindings the dialog follows (so a key the person rebound in Pi works here too). */
export const KEYS = {
  up: "tui.select.up", down: "tui.select.down", pageUp: "tui.select.pageUp", pageDown: "tui.select.pageDown",
  confirm: "tui.select.confirm", cancel: "tui.select.cancel",
} as const;
/** Keys of their own: a line of text at a time, and its start and end. */
const LINE_UP = "shift+up", LINE_DOWN = "shift+down", START = "home", END = "end";
/** The dialog's words. */
export const WORDS = {
  position: (first: number, last: number, total: number) => `lines ${first}-${last} of ${total}`,
  more: "more below", choose: "choose", scroll: "scroll", select: "select", stop: "stop",
};

/** What the dialog shows: the text to read, the question under it and the choices, in order. */
export type Page = { text: string; question: string; options: string[] };
/** The parts of Pi's theme the dialog uses. */
type Theme = { fg: (color: string, text: string) => string; bold: (text: string) => string };
/** The parts of Pi's key bindings the dialog uses. */
type Keybindings = { matches: (data: string, id: string) => boolean; getKeys: (id: string) => string[] };
/** The parts of Pi's TUI the dialog uses: the terminal's height and a redraw. */
type Tui = { terminal: { rows: number }; requestRender: () => void };
/** A mouse event as Pi passes it (wheelDelta in lines, negative up). */
type Mouse = { type: string; wheelDelta?: number };

/**
 * Ask the person about page in a scrolling dialog in Pi's terminal UI.
 * @param ctx a command's context in the terminal UI (ctx.ui.custom shows the dialog in place of the editor)
 * @param page the text, the question and the choices
 * @returns the choice taken, or undefined when the person stopped (Esc)
 */
export async function askInPager(ctx: any, page: Page): Promise<string | undefined> {
  return await ctx.ui.custom((tui: Tui, theme: Theme, keybindings: Keybindings, done: (choice: string | undefined) => void) =>
    pagerView(page, tui, theme, keybindings, done));
}

/**
 * The dialog as a Pi component: it draws itself at most as tall as the terminal allows (so nothing of it is cut off)
 * and moves the text or the choice on each key.
 * @param page the text, the question and the choices
 * @param tui Pi's TUI (its terminal's height, and a redraw after a key)
 * @param theme Pi's theme
 * @param keybindings Pi's key bindings
 * @param done called once with the choice taken, or undefined when the person stopped
 * @returns the component ctx.ui.custom shows
 */
export function pagerView(page: Page, tui: Tui, theme: Theme, keybindings: Keybindings, done: (choice: string | undefined) => void) {
  let selected = 0;            // the highlighted choice
  let top = 0;                 // the first row of text shown
  let textRows = MIN_TEXT_ROWS; // rows of text shown in the last drawing (a page for PgUp/PgDn)
  let wrapped: string[] = [];  // the text wrapped to wrappedWidth
  let wrappedWidth = -1;
  let closed = false;

  /** Wrap the text (each line of it, blank ones kept) to width columns, once per width. */
  const wrap = (width: number): string[] => {
    if (width !== wrappedWidth) { wrapped = wrapTextWithAnsi(page.text, Math.max(1, width - 2 * PAD)); wrappedWidth = width; }
    return wrapped;
  };
  /** Move the text by rows (negative up), kept between its start and the last full window. */
  const scroll = (rows: number) => { top = Math.max(0, Math.min(top + rows, Math.max(0, wrapped.length - textRows))); };
  /** Close the dialog with choice, once. */
  const finish = (choice: string | undefined) => { if (!closed) { closed = true; done(choice); } };
  /** Keys as Pi shows them (its first binding, e.g. pageDown), for the hint line. */
  const keyName = (id: string) => keybindings.getKeys(id)[0] ?? id;

  return {
    /** Pi's fullscreen mode gives PgUp/PgDn to this dialog, not to the transcript behind it. */
    capturesViewportInput: true,

    /**
     * Draw the dialog: a border, the window of text, where it is in the text, the question, the choices, the keys and a
     * border. The text gets the rows the terminal has left, at least MIN_TEXT_ROWS. The last line carries Pi's cursor
     * marker: if the screen is still shorter than expected, Pi keeps that line in view and cuts the text's top instead
     * of the choices.
     * @param width the columns to draw in
     * @returns the lines, none wider than width
     */
    render(width: number): string[] {
      const fit = (line: string) => truncateToWidth(line, width);
      const pad = " ".repeat(PAD);
      const lines = wrap(width);
      const question = wrapTextWithAnsi(page.question, Math.max(1, width - 2 * PAD));
      const hints = [`↑↓ ${WORDS.choose}`, `${keyName(KEYS.pageUp)}/${keyName(KEYS.pageDown)} ${WORDS.scroll}`,
        `${keyName(KEYS.confirm)} ${WORDS.select}`, `${keyName(KEYS.cancel)} ${WORDS.stop}`].join("  ");
      // Every row but the text's: 2 borders, the position, 3 blank rows, the question, the choices and the keys.
      const fixed = 2 + 1 + 3 + question.length + page.options.length + 1;
      textRows = Math.max(MIN_TEXT_ROWS, tui.terminal.rows - SCREEN_RESERVE - fixed);
      scroll(0);                                                     // the terminal or the text's width may have changed
      const shown = lines.slice(top, top + textRows);
      const last = Math.min(top + textRows, lines.length);
      const position = lines.length > textRows
        ? WORDS.position(top + 1, last, lines.length) + (last < lines.length ? ` · ${WORDS.more}` : "")
        : "";
      const border = theme.fg("border", "─".repeat(Math.max(1, width)));
      return [
        fit(border),
        ...shown.map((l) => fit(pad + theme.fg("text", l))),
        fit(pad + theme.fg("muted", position)),
        "",
        ...question.map((l) => fit(pad + theme.fg("accent", theme.bold(l)))),
        ...page.options.map((o, i) => fit(i === selected ? pad + theme.fg("accent", `→ ${o}`) : `${pad}  ${theme.fg("text", o)}`)),
        "",
        fit(pad + theme.fg("dim", hints)),
        "",
        CURSOR_MARKER + fit(border),
      ];
    },

    /**
     * Follow a key: Up/Down (or k/j) pick a choice, PgUp/PgDn move the text a window less one row, Shift+Up/Down a row,
     * Home/End to its start and end, Enter takes the choice and Esc stops.
     * @param data the key as the terminal sent it
     */
    handleInput(data: string): void {
      if (keybindings.matches(data, KEYS.up) || data === "k") selected = Math.max(0, selected - 1);
      else if (keybindings.matches(data, KEYS.down) || data === "j") selected = Math.min(page.options.length - 1, selected + 1);
      else if (keybindings.matches(data, KEYS.pageUp)) scroll(-Math.max(1, textRows - 1));
      else if (keybindings.matches(data, KEYS.pageDown)) scroll(Math.max(1, textRows - 1));
      else if (matchesKey(data, LINE_UP)) scroll(-LINE_STEP);
      else if (matchesKey(data, LINE_DOWN)) scroll(LINE_STEP);
      else if (matchesKey(data, START)) top = 0;
      else if (matchesKey(data, END)) scroll(wrapped.length);
      else if (keybindings.matches(data, KEYS.confirm)) { finish(page.options[selected]); return; }
      else if (keybindings.matches(data, KEYS.cancel)) { finish(undefined); return; }
      else return;
      tui.requestRender();
    },

    /**
     * Scroll the text with the mouse wheel.
     * @param event Pi's mouse event
     * @returns handled for a wheel event (so the transcript behind does not scroll too), otherwise nothing
     */
    handleMouse(event: Mouse) {
      if (event.type !== "wheel" || !event.wheelDelta) return undefined;
      scroll(event.wheelDelta * LINE_STEP);
      tui.requestRender();
      return { handled: true };
    },

    /** Forget the wrapped text (the theme changed): the next drawing wraps it again. */
    invalidate(): void { wrappedWidth = -1; },
  };
}

/**
 * training pager: the review's dialog in the terminal. A proposal (what COS understood, its rule and every example in
 * full) can be longer than the screen; Pi's select dialog shows it as its title and cuts it off at the bottom of the
 * screen, options included. This dialog keeps the question and its choices on screen under a window of the text that
 * scrolls: PgUp/PgDn, Shift+Up/Down, Home/End and the mouse wheel move the text, Up/Down pick a choice, Enter takes it,
 * Esc stops; the Emacs and Vim keys (Ctrl+V/Alt+V, Ctrl+D/U, g/G, j/k, Ctrl+G and q) work in every key mode. index.ts passes askInPager to wire() (logic.ts), which uses it in Pi's terminal UI and the plain select
 * elsewhere.
 * A page with blocks (cos-train's labelled parts of a proposal, ct/synth.py blocks) is drawn from them instead of its
 * plain text: each example under a rule naming it ("Example 2 of 3"), the answer COS learns behind a bar in Pi's
 * diff-added colour and the original it replaces behind one in the diff-removed colour, its text dimmed, so the two
 * read apart at a glance; the person's correction stands out in the warning colour. Tab and Shift+Tab jump to the next
 * and previous example, and the position line says which example is in view.
 */
import { CURSOR_MARKER, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { typedChar } from "../options/menu.ts";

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
/** Keys of their own: a line of text at a time, its start and end, and the next and previous example. */
const LINE_UP = "shift+up", LINE_DOWN = "shift+down", START = "home", END = "end", NEXT = "tab", PREVIOUS = "shift+tab";
/** The dialog's words. */
export const WORDS = {
  position: (first: number, last: number, total: number) => `lines ${first}-${last} of ${total}`,
  more: "more below", choose: "choose", scroll: "scroll", select: "select", stop: "stop", examples: "example",
  example: (i: number, n: number) => `Example ${i} of ${n}`,
  legendNew: "the answer COS learns to give", legendOld: "the original it replaces",
  chosen: "New answer", original: "Original", correction: "Your correction:",
  chosenNote: (n: number) => `what COS learns to say · ${n} characters`,
  originalNote: (n: number) => `what it replaces · ${n} characters`,
};
/** The bar in front of an answer's lines. */
const BAR = "▌ ";

/** One labelled part of a proposal (ct/synth.py blocks). */
export type Block = { kind: string; label: string; body: string; index?: number; of?: number };

/** What the dialog shows: the text to read, the question under it and the choices, in order. */
export type Page = { text: string; question: string; options: string[]; blocks?: Block[] };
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
  let wrapped: string[] = [];  // the text wrapped (and drawn, for blocks) to wrappedWidth
  let anchors: number[] = [];  // the row of each example's rule in wrapped, in order
  let jumped: number | undefined; // the example Tab or Shift+Tab went to (1-based; 0 the start), until the text scrolls
  let wrappedWidth = -1;
  let closed = false;

  /** The text's rows for width columns, once per width: the blocks drawn (drawBlocks), else the plain text wrapped
   *  (each line of it, blank ones kept) in the text colour. */
  const wrap = (width: number): string[] => {
    if (width === wrappedWidth) return wrapped;
    const inner = Math.max(1, width - 2 * PAD);
    if (page.blocks?.length) ({ rows: wrapped, anchors } = drawBlocks(page.blocks, inner, theme));
    else { wrapped = wrapTextWithAnsi(page.text, inner).map((l) => theme.fg("text", l)); anchors = []; }
    wrappedWidth = width;
    return wrapped;
  };
  /** The example in view (1-based; 0 above the first): the one Tab or Shift+Tab went to (near the end the window
   *  cannot bring its rule to the top), else the one whose rule is at or above the text's first row. */
  const exampleInView = () => jumped ?? anchors.filter((row) => row <= top).length;
  /** Show example i (1-based; 0 the start of the text): its rule at the top, as far as the text allows. */
  const jump = (i: number) => { top = i ? anchors[i - 1] : 0; scroll(0); jumped = i; };
  /** Move the text by rows (negative up), kept between its start and the last full window. */
  const scroll = (rows: number) => { top = Math.max(0, Math.min(top + rows, Math.max(0, wrapped.length - textRows))); };
  /** Close the dialog with choice, once. */
  const finish = (choice: string | undefined) => { if (!closed) { closed = true; done(choice); } };
  /** Keys as Pi shows them (its first binding, e.g. pageDown), for the hint line. */
  const keyName = (id: string) => keybindings.getKeys(id)[0] ?? id;

  const view = {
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
        ...(anchors.length > 1 ? [`tab/shift+tab ${WORDS.examples}`] : []),
        `${keyName(KEYS.confirm)} ${WORDS.select}`, `${keyName(KEYS.cancel)} ${WORDS.stop}`].join("  ");
      // Every row but the text's: 2 borders, the position, 3 blank rows, the question, the choices and the keys.
      const fixed = 2 + 1 + 3 + question.length + page.options.length + 1;
      textRows = Math.max(MIN_TEXT_ROWS, tui.terminal.rows - SCREEN_RESERVE - fixed);
      scroll(0);                                                     // the terminal or the text's width may have changed
      const shown = lines.slice(top, top + textRows);
      const last = Math.min(top + textRows, lines.length);
      const inView = exampleInView();
      const position = [
        ...(inView ? [WORDS.example(inView, anchors.length)] : []),
        ...(lines.length > textRows ? [WORDS.position(top + 1, last, lines.length)] : []),
        ...(last < lines.length ? [WORDS.more] : []),
      ].join(" · ");
      const border = theme.fg("border", "─".repeat(Math.max(1, width)));
      return [
        fit(border),
        ...shown.map((l) => fit(pad + l)),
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
     * Home/End to its start and end, Tab/Shift+Tab to the next and previous example's rule, Enter takes the choice and
     * Esc stops. The Emacs and Vim keys work in every key mode (the dialog types nothing, so no letter is lost): Ctrl+V
     * and Alt+V a window, Ctrl+D and Ctrl+U half of one, g and G the start and end, Ctrl+G and q stop; Ctrl+N/P pick a
     * choice when the key mode added them to Pi's bindings.
     * @param data the key as the terminal sent it
     */
    handleInput(data: string): void {
      if (anchors.length && (matchesKey(data, NEXT) || matchesKey(data, PREVIOUS))) {
        const i = exampleInView() + (matchesKey(data, NEXT) ? 1 : -1);
        if (i >= 0 && i <= anchors.length) { jump(i); tui.requestRender(); }
        return;
      }
      const at = top;
      view.move(data);
      if (top !== at) jumped = undefined;                           // the text moved: the rule at the top names the example
    },

    /**
     * The keys other than Tab and Shift+Tab (handleInput).
     * @param data the key as the terminal sent it
     */
    move(data: string): void {
      const ch = typedChar(data);                                    // a letter, also as the Kitty protocol sends it
      if (keybindings.matches(data, KEYS.up) || ch === "k") selected = Math.max(0, selected - 1);
      else if (keybindings.matches(data, KEYS.down) || ch === "j") selected = Math.min(page.options.length - 1, selected + 1);
      else if (keybindings.matches(data, KEYS.pageUp)) scroll(-Math.max(1, textRows - 1));
      else if (keybindings.matches(data, KEYS.pageDown)) scroll(Math.max(1, textRows - 1));
      else if (matchesKey(data, LINE_UP)) scroll(-LINE_STEP);
      else if (matchesKey(data, LINE_DOWN)) scroll(LINE_STEP);
      else if (matchesKey(data, START) || ch === "g") top = 0;
      else if (matchesKey(data, END) || ch === "G") scroll(wrapped.length);
      else if (matchesKey(data, "ctrl+v")) scroll(Math.max(1, textRows - 1));                 // Emacs' page keys
      else if (matchesKey(data, "alt+v")) scroll(-Math.max(1, textRows - 1));
      else if (matchesKey(data, "ctrl+d")) scroll(Math.max(1, Math.floor(textRows / 2)));     // Vim's half pages
      else if (matchesKey(data, "ctrl+u")) scroll(-Math.max(1, Math.floor(textRows / 2)));
      else if (matchesKey(data, "ctrl+g") || ch === "q") { finish(undefined); return; }       // keyboard-quit, Vim's q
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
      jumped = undefined;
      tui.requestRender();
      return { handled: true };
    },

    /** Forget the wrapped text (the theme changed): the next drawing wraps it again. */
    invalidate(): void { wrappedWidth = -1; },
  };
  return view;
}

/**
 * A proposal's blocks drawn as rows of width columns, in the theme's colours: the heading bold in the accent colour, a
 * legend of the two bars when there are answers, the person's correction in the warning colour, each example under a
 * rule naming it, then its question in bold; the answer COS learns behind the diff-added bar, the original behind the
 * diff-removed bar in muted text, each with a header saying what it is and its length.
 * @param blocks the proposal's parts (ct/synth.py blocks)
 * @param width the columns for the text
 * @param theme Pi's theme
 * @returns the rows, and the row of each example's rule
 */
export function drawBlocks(blocks: Block[], width: number, theme: Theme): { rows: string[]; anchors: number[] } {
  const rows: string[] = [], anchors: number[] = [];
  const wrapped = (text: string, columns = width) => wrapTextWithAnsi(text, Math.max(1, columns));
  const add = (text: string, color: string) => rows.push(...wrapped(text).map((l) => theme.fg(color, l)));
  const barred = (body: string, bar: string, color: string) =>
    rows.push(...wrapped(body, width - BAR.length).map((l) => theme.fg(bar, BAR) + theme.fg(color, l)));
  const header = (bar: string, name: string, note: string) =>
    rows.push(truncateToWidth(theme.fg(bar, theme.bold(BAR + name)) + theme.fg("dim", ` · ${note}`), width));
  for (const b of blocks) {
    if (b.kind === "heading") add(b.body, "accent");
    else if (b.kind === "understanding") add(b.body, "text");
    else if (b.kind === "correction") rows.push(...wrapped(`✎ ${WORDS.correction} ${b.body}`).map((l) => theme.fg("warning", l)));
    else if (b.kind === "summary") {
      rows.push("");
      add(b.body, "muted");
      if (blocks.some((x) => x.kind === "chosen")) {
        rows.push(truncateToWidth(`${theme.fg("toolDiffAdded", BAR)}${theme.fg("dim", WORDS.legendNew)}   ` +
          `${theme.fg("toolDiffRemoved", BAR)}${theme.fg("dim", WORDS.legendOld)}`, width));
      }
    } else if (b.kind === "question" && b.index) {
      rows.push("");
      anchors.push(rows.length);
      const name = ` ${WORDS.example(b.index, b.of ?? b.index)} `;
      rows.push(theme.fg("borderMuted", "──") + theme.fg("accent", theme.bold(name)) +
        theme.fg("borderMuted", "─".repeat(Math.max(0, width - 2 - name.length))));
      rows.push(...wrapped(b.body).map((l) => theme.bold(theme.fg("text", l))));
    } else if (b.kind === "chosen") {
      rows.push("");
      header("toolDiffAdded", WORDS.chosen, WORDS.chosenNote(b.body.length));
      barred(b.body, "toolDiffAdded", "text");
    } else if (b.kind === "original") {
      rows.push("");
      header("toolDiffRemoved", WORDS.original, WORDS.originalNote(b.body.length));
      barred(b.body, "toolDiffRemoved", "muted");
    } else if (b.kind === "failures" || b.kind === "unreadable") { if (rows.length) rows.push(""); add(b.body, "warning"); }
    else if (b.kind === "question") { rows.push(""); add(`${b.label} ${b.body}`, "text"); }
    else { rows.push(""); add(b.body, "muted"); }
  }
  return { rows, anchors };
}

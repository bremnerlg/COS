/**
 * menu: COS's one menu component. The Options panel, its pages (sources, models, the Hugging Face browser) and every
 * other COS menu are pages of it, so they look alike (Pi's settings theme) and take the same keys in each key mode
 * (the interface.keys setting):
 *
 *   all modes  ↑↓ move, PgUp/PgDn a page, Home/End, Enter or Space (or →) change or open, ← back, Esc back
 *   standard   typing searches (the rows are filtered as you type); Esc clears the search first
 *   emacs      typing searches; Ctrl+N/P move, Ctrl+V/Alt+V a page, Alt+</Alt+> first/last, Ctrl+F open, Ctrl+B
 *              back, Ctrl+S the next match, Ctrl+G cancel (as Esc)
 *   vim        j/k move, l open, h back, gg/G first/last, Ctrl+D/U half a page, / searches (Enter keeps the search,
 *              Esc drops it), n/N the next and previous match, q closes the menu
 *
 * A page gives its rows each time it is drawn, so a value changed elsewhere shows at once. A row changes in place
 * (cycle: a toggle or choice), opens a page of its own (open), or runs something that needs Pi's dialogs (run): the
 * menu then closes with that action and its place, and openMenu runs it and opens the menu again where it was. A page
 * may search remotely (remote, the Hugging Face browser): what is typed filters the rows shown at once, and after a
 * pause (DEBOUNCE_MS, at least remoteMin characters, MIN_REMOTE unless the page says) the remote results replace them;
 * a change to what the search also depends on (remoteKey: a sort, filters) searches again at once.
 *
 * Outside Pi's terminal UI (RPC), openMenu walks the same pages with Pi's select dialog.
 */
import { CURSOR_MARKER, decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** The key modes (the interface.keys setting). */
export type KeyMode = "standard" | "emacs" | "vim";
/** Rows left to the rest of Pi's screen (as the training pager leaves). */
export const SCREEN_RESERVE = 6;
/** The fewest rows of the list shown, however small the terminal. */
export const MIN_ROWS = 4;
/** How long the typing must pause before a remote search is asked (ms). */
export const DEBOUNCE_MS = 350;
/** The fewest characters a remote search is asked with. */
export const MIN_REMOTE = 2;
/** The widest the label column gets, as a share of the width. */
const LABEL_SHARE = 0.55;
/** Pi's key bindings the menu follows, so a key the person rebound in Pi works here too. */
export const KEYS = {
  up: "tui.select.up", down: "tui.select.down", pageUp: "tui.select.pageUp", pageDown: "tui.select.pageDown",
  confirm: "tui.select.confirm", cancel: "tui.select.cancel",
} as const;
/** The menu's words. */
export const WORDS = {
  search: "Search: ", noMatch: "Nothing matches.", empty: "Nothing here.", searching: "searching …",
  changed: "•", cursor: "→ ", locked: (by: string) => `set by ${by}`, remoteFailed: (why: string) => `Search failed: ${why}`,
  hints: {
    standard: "↑↓ move · type to search · Enter change · ← or Esc back",
    emacs: "C-n/C-p move · type to search, C-s next · Enter change · C-b or C-g back",
    vim: "j/k move · / search, n/N next · Enter or l change · h or Esc back · q close",
  } as Record<KeyMode, string>,
};

/** One row of a page. */
export type Row = {
  id: string;
  label: string;
  /** The current value, shown beside the label. */
  value?: string;
  /** Marked (•) when the value differs from its default. */
  changed?: boolean;
  /** Shown under the list while the row is selected. */
  help?: string;
  /** Why the row cannot be changed (an environment variable decides it); Enter then does nothing. */
  locked?: string;
  /** More words a search matches (a group's name, say). */
  keywords?: string;
  /** Change the value in place: step 1 for the next value, -1 for the previous one. */
  cycle?: (step: 1 | -1) => void;
  /** The page the row opens. */
  open?: () => Page;
  /** Something that needs Pi's dialogs: the menu closes, runs it, and opens again where it was. */
  run?: () => Promise<void> | void;
};
/** A page of rows. */
export type Page = {
  id: string;
  title: string;
  rows: () => Row[];
  /** The rows a search looks through, when not the page's own (the first page searches every setting). */
  searchRows?: () => Row[];
  /** A remote search: the rows for a query. */
  remote?: (query: string, signal: AbortSignal) => Promise<Row[]>;
  /** What else the remote search depends on (a sort order, filters): when it changes, the search is asked again. */
  remoteKey?: () => string;
  /** The fewest characters the remote search is asked with (MIN_REMOTE when left out; 0 searches as the page opens). */
  remoteMin?: number;
  /** Lines under the title (a sort order, filters). */
  header?: () => string[];
  /** Keys of the page's own (Tab to sort, say): true when the key was taken. */
  keys?: (data: string, mode: KeyMode) => boolean;
  /** A hint of the page's own keys, shown before the usual ones. */
  hint?: string;
  /** What shows when there are no rows (before a search, say). */
  empty?: string;
};
/** Where the menu is: each page open, with its selected row, first row shown and search. */
export type Frame = { page: Page; selected: number; top: number; query: string };
/** What the menu closed with: a row's action to run, and the place to open again at; undefined when closed. */
export type Outcome = { run: () => Promise<void> | void; frames: Frame[] } | undefined;
/** How rows look: Pi's settings theme (getSettingsListTheme), or the same made from Pi's theme. */
export type Look = {
  label: (text: string, selected: boolean) => string; value: (text: string, selected: boolean) => string;
  description: (text: string) => string; cursor: string; hint: (text: string) => string;
  title: (text: string) => string; border: (text: string) => string; muted: (text: string) => string;
};
/** The parts of Pi's theme the menu uses. */
type Theme = { fg: (color: string, text: string) => string; bold: (text: string) => string };
/** The parts of Pi's key bindings the menu uses. */
type Keybindings = { matches: (data: string, id: string) => boolean };
/** The parts of Pi's TUI the menu uses: the terminal's height and a redraw. */
type Tui = { terminal: { rows: number }; requestRender: () => void };

/**
 * How the menu looks with Pi's theme: rows as Pi's settings list draws them when its theme is given.
 * @param theme Pi's theme
 * @param settings Pi's settings-list theme (getSettingsListTheme()), when it can be had
 * @returns the look
 */
export function lookOf(theme: Theme, settings?: Partial<Look>): Look {
  return {
    label: settings?.label ?? ((t, sel) => (sel ? theme.fg("accent", t) : theme.fg("text", t))),
    value: settings?.value ?? ((t, sel) => (sel ? theme.fg("accent", t) : theme.fg("muted", t))),
    description: settings?.description ?? ((t) => theme.fg("dim", t)),
    cursor: settings?.cursor ?? WORDS.cursor,
    hint: settings?.hint ?? ((t) => theme.fg("dim", t)),
    title: (t) => theme.fg("accent", theme.bold(t)),
    border: (t) => theme.fg("border", t),
    muted: (t) => theme.fg("muted", t),
  };
}

/**
 * The rows a search keeps: those whose label, value, keywords or help hold every word of the query (case ignored).
 * @param rows the rows searched
 * @param query what was typed
 * @returns the rows kept: those whose label holds every word first, then the rest, each in the rows' order
 */
export function filterRows(rows: Row[], query: string): Row[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  const matching = rows.filter((r) => {
    const text = [r.label, r.value ?? "", r.keywords ?? "", r.help ?? ""].join(" ").toLowerCase();
    return words.every((w) => text.includes(w));
  });
  const inLabel = (r: Row) => words.every((w) => r.label.toLowerCase().includes(w));
  return [...matching.filter(inLabel), ...matching.filter((r) => !inLabel(r))];      // names first, in their order
}

/**
 * The character a key types, or undefined for a key that types none (arrows, Ctrl+…, Enter).
 * @param data the key as the terminal sent it
 * @returns the character
 */
export function typedChar(data: string): string | undefined {
  const kitty = decodeKittyPrintable(data);
  if (kitty !== undefined) return kitty;
  return data.length === 1 && data >= " " && data !== "\x7f" ? data : undefined;
}

/**
 * The menu as a Pi component (for ctx.ui.custom).
 * @param root the first page, or the frames to open at (from an Outcome)
 * @param mode the key mode
 * @param tui Pi's TUI
 * @param look how rows look
 * @param keybindings Pi's key bindings
 * @param done called once: with a row's action and the place, or undefined when the menu was closed
 * @param debounceMs the pause before a remote search (tests pass 0)
 * @returns the component
 */
export function menuView(root: Page | Frame[], mode: KeyMode, tui: Tui, look: Look, keybindings: Keybindings,
  done: (o: Outcome) => void, debounceMs = DEBOUNCE_MS) {
  const frames: Frame[] = Array.isArray(root) ? root.map((f) => ({ ...f })) : [{ page: root, selected: 0, top: 0, query: "" }];
  let searching = false;                  // vim: typing goes into the search (after /)
  let pendingG = false;                   // vim: the first g of gg
  let listRows = MIN_ROWS;                // rows of the list in the last drawing (a page for PgUp/PgDn)
  let closed = false;
  let remote: { key: string; rows: Row[]; error: string } | undefined;     // the last remote search's result
  let asked = "";                         // the key of the remote search asked last (running or done)
  let remoteBusy = false;
  let remoteTimer: ReturnType<typeof setTimeout> | undefined;
  let remoteAbort: AbortController | undefined;

  const frame = () => frames[frames.length - 1];
  /** Whether the page's remote search covers its query now, and the key its result is kept under. */
  const remoteOn = (f: Frame) => !!f.page.remote && f.query.trim().length >= (f.page.remoteMin ?? MIN_REMOTE);
  const keyOf = (f: Frame) => `${f.query.trim()}\u0000${f.page.remoteKey?.() ?? ""}`;
  /** The rows shown: the remote results for the query when they are in, else the page's rows filtered. */
  const shown = (): Row[] => {
    const f = frame();
    if (remoteOn(f) && remote && remote.key === keyOf(f)) return remote.rows;
    const base = f.query && f.page.searchRows ? f.page.searchRows() : f.page.rows();
    return filterRows(base, f.query);
  };
  /** Keep the selected row on the list and in the window. */
  const clamp = (rows: Row[]) => {
    const f = frame();
    f.selected = Math.max(0, Math.min(f.selected, rows.length - 1));
    if (f.selected < f.top) f.top = f.selected;
    if (f.selected >= f.top + listRows) f.top = f.selected - listRows + 1;
    f.top = Math.max(0, Math.min(f.top, Math.max(0, rows.length - listRows)));
  };
  const finish = (o: Outcome) => { if (closed) return; closed = true; stopRemote(); done(o); };
  const stopRemote = () => { if (remoteTimer) clearTimeout(remoteTimer); remoteTimer = undefined; remoteAbort?.abort(); remoteAbort = undefined; remoteBusy = false; };
  /** After the query changed: back to the first row (the remote search follows in syncRemote). */
  const queryChanged = () => { const f = frame(); f.selected = 0; f.top = 0; };
  /** Ask the remote search again when what it depends on (the query, the page's remoteKey) changed: after the pause
   *  when the query was typed, at once otherwise (a page opened, a sort changed). */
  const syncRemote = (typed: boolean) => {
    const f = frame();
    if (!remoteOn(f)) { if (asked) { stopRemote(); asked = ""; } return; }
    const key = keyOf(f);
    if (key === asked) return;
    stopRemote();
    asked = key;
    const query = f.query.trim(), page = f.page;
    remoteBusy = true;
    remoteTimer = setTimeout(() => {
      const abort = new AbortController();
      remoteAbort = abort;
      page.remote!(query, abort.signal).then(
        (rows) => { if (!abort.signal.aborted) { remote = { key, rows, error: "" }; remoteBusy = false; tui.requestRender(); } },
        (e) => { if (!abort.signal.aborted) { remote = { key, rows: [], error: e instanceof Error ? e.message : String(e) }; remoteBusy = false; tui.requestRender(); } });
    }, typed ? debounceMs : 0);
  };
  /** Forget the remote search (another page is shown). */
  const leaveRemote = () => { stopRemote(); remote = undefined; asked = ""; };
  /** Go back a page; at the first page, close. */
  const back = () => {
    if (frames.length > 1) { frames.pop(); leaveRemote(); searching = false; return; }
    finish(undefined);
  };
  /** Enter on the selected row: change it, open its page, or close to run its action. */
  const choose = (step: 1 | -1 = 1) => {
    const rows = shown();
    const row = rows[frame().selected];
    if (!row || row.locked) return;
    if (row.cycle) { row.cycle(step); return; }
    if (row.open) { frames.push({ page: row.open(), selected: 0, top: 0, query: "" }); searching = false; leaveRemote(); return; }
    if (row.run) finish({ run: row.run, frames: frames.map((f) => ({ ...f })) });
  };
  const move = (by: number, wrap = false) => {
    const rows = shown();
    if (!rows.length) return;
    const f = frame();
    f.selected = wrap ? (f.selected + by + rows.length) % rows.length : Math.max(0, Math.min(rows.length - 1, f.selected + by));
  };
  const toEnd = (last: boolean) => { frame().selected = last ? Math.max(0, shown().length - 1) : 0; };
  /** Type into the search, or take a character off it. */
  const edit = (ch: string | undefined, erase = false) => {
    const f = frame();
    if (erase) f.query = f.query.slice(0, -1); else f.query += ch ?? "";
    queryChanged();
  };

  /**
   * Follow one key, in the key mode's way.
   * @param data the key as the terminal sent it
   */
  const key = (data: string): void => {
    const f = frame();
    const kb = (id: string) => keybindings.matches(data, id);
    const ch = typedChar(data);
    // a vim search being typed takes every key but Enter and Esc
    if (mode === "vim" && searching) {
      if (kb(KEYS.confirm)) { searching = false; return; }
      if (kb(KEYS.cancel)) { searching = false; f.query = ""; queryChanged(); return; }
      if (matchesKey(data, "backspace")) { if (!f.query) searching = false; else edit(undefined, true); return; }
      if (ch !== undefined) edit(ch);
      return;
    }
    if (f.page.keys?.(data, mode)) return;
    // moves every mode shares
    if (kb(KEYS.up)) return move(-1);
    if (kb(KEYS.down)) return move(1);
    if (kb(KEYS.pageUp)) return move(-Math.max(1, listRows - 1));
    if (kb(KEYS.pageDown)) return move(Math.max(1, listRows - 1));
    if (matchesKey(data, "home")) return toEnd(false);
    if (matchesKey(data, "end")) return toEnd(true);
    if (kb(KEYS.confirm) || matchesKey(data, "right")) return choose(1);
    if (matchesKey(data, "left")) return back();
    if (kb(KEYS.cancel) || (mode === "emacs" && matchesKey(data, "ctrl+g"))) {
      if (f.query) { f.query = ""; queryChanged(); return; }
      return back();
    }
    if (mode === "emacs") {
      if (matchesKey(data, "ctrl+n")) return move(1);
      if (matchesKey(data, "ctrl+p")) return move(-1);
      if (matchesKey(data, "ctrl+v")) return move(Math.max(1, listRows - 1));
      if (matchesKey(data, "alt+v")) return move(-Math.max(1, listRows - 1));
      if (data === "\x1b<") return toEnd(false);
      if (data === "\x1b>") return toEnd(true);
      if (matchesKey(data, "ctrl+f")) return choose(1);
      if (matchesKey(data, "ctrl+b")) return back();
      if (matchesKey(data, "ctrl+s")) return move(1, true);
      if (matchesKey(data, "ctrl+r")) return move(-1, true);
    }
    if (mode === "vim") {
      const g = pendingG; pendingG = false;
      if (matchesKey(data, "ctrl+d")) return move(Math.max(1, Math.floor(listRows / 2)));
      if (matchesKey(data, "ctrl+u")) return move(-Math.max(1, Math.floor(listRows / 2)));
      switch (ch) {
        case "j": return move(1);
        case "k": return move(-1);
        case "l": return choose(1);
        case "h": return back();
        case "G": return toEnd(true);
        case "g": if (g) toEnd(false); else pendingG = true; return;
        case "/": searching = true; f.query = ""; queryChanged(); return;
        case "n": return move(1, true);
        case "N": return move(-1, true);
        case "q": return finish(undefined);
        case " ": return choose(1);
      }
      return;                                                         // other letters do nothing in vim mode
    }
    // standard and emacs: Space changes the row when no search is typed; typing searches
    if (ch === " " && !f.query) return choose(1);
    if (matchesKey(data, "backspace")) { if (f.query) edit(undefined, true); return; }
    if (ch !== undefined) edit(ch);
  };

  syncRemote(false);                      // a page that searches with nothing typed starts as it opens

  return {
    /** Pi's fullscreen mode gives PgUp/PgDn to the menu, not to the transcript behind it. */
    capturesViewportInput: true,

    /**
     * Draw the menu: a border, the page's title, the search, the page's header, a window of rows, the selected row's
     * help, the keys, a border.
     * @param width the columns to draw in
     * @returns the lines, none wider than width
     */
    render(width: number): string[] {
      const f = frame();
      const fit = (l: string) => truncateToWidth(l, width);
      const rows = shown();
      const title = frames.map((x) => x.page.title).join(" › ");
      const header = f.page.header?.() ?? [];
      const searchLine = f.query || (mode === "vim" && searching) || (mode !== "vim" && f.page.remote)
        ? [" " + look.muted(WORDS.search) + f.query + (mode !== "vim" || searching ? "_" : "") +
          (remoteBusy ? "  " + look.muted(WORDS.searching) : "")]
        : [];
      const sel = rows[f.selected];
      const help = sel ? [sel.locked ? `${sel.help ?? ""} (${WORDS.locked(sel.locked)})`.trim() : sel.help ?? ""].filter(Boolean) : [];
      const helpLines = help.flatMap((h) => wrapTextWithAnsi(h, Math.max(10, width - 2))).slice(0, 3);
      const hint = [f.page.hint, WORDS.hints[mode]].filter(Boolean).join(" · ");
      const fixed = 2 + 1 + searchLine.length + header.length + 1 + helpLines.length + 1 + 1;
      listRows = Math.max(MIN_ROWS, tui.terminal.rows - SCREEN_RESERVE - fixed);
      clamp(rows);
      const labelWidth = Math.min(Math.floor(width * LABEL_SHARE), Math.max(8, ...rows.map((r) => visibleWidth(r.label))) + 2);
      const cursorWidth = visibleWidth(look.cursor);
      const line = (r: Row, i: number) => {
        const on = i === f.selected;
        const label = r.label.length > labelWidth - 1 ? truncateToWidth(r.label, labelWidth - 1) : r.label;
        const pad = " ".repeat(Math.max(1, labelWidth - visibleWidth(label)));
        const value = (r.value ?? "") + (r.changed ? ` ${WORDS.changed}` : "") + (r.locked ? ` (${WORDS.locked(r.locked)})` : "");
        return fit((on ? look.cursor : " ".repeat(cursorWidth)) + look.label(label, on) + pad + look.value(value, on));
      };
      const empty = remote?.error && remote.key === keyOf(f) ? WORDS.remoteFailed(remote.error)
        : f.query ? WORDS.noMatch : f.page.empty ?? WORDS.empty;
      const body = rows.length ? rows.slice(f.top, f.top + listRows).map((r, i) => line(r, f.top + i)) : [" " + look.muted(empty)];
      const more = rows.length > listRows ? look.muted(` ${f.top + 1}-${Math.min(rows.length, f.top + listRows)} of ${rows.length}`) : "";
      const border = look.border("─".repeat(Math.max(1, width)));
      return [
        fit(border),
        fit(" " + look.title(title) + more),
        ...searchLine.map(fit),
        ...header.map((h) => fit(" " + look.muted(h))),
        "",
        ...body,
        "",
        ...helpLines.map((h) => fit(" " + look.description(h))),
        fit(" " + look.hint(hint)),
        CURSOR_MARKER + fit(border),
      ];
    },

    /**
     * Follow a key, then draw again.
     * @param data the key as the terminal sent it
     */
    handleInput(data: string): void {
      if (closed) return;
      const before = frame().query;
      key(data);
      if (closed) return;
      syncRemote(frame().query !== before);
      tui.requestRender();
    },

    /** Nothing cached depends on the theme. */
    invalidate(): void { /* rows are drawn afresh each time */ },

    /** Stop a remote search that is still going. */
    dispose(): void { stopRemote(); },
  };
}

/** A command's or shortcut's context, as far as the menu uses it. */
type Ctx = {
  mode?: string;
  ui: {
    custom?: (factory: (tui: Tui, theme: Theme, keybindings: Keybindings, done: (o: Outcome) => void) => unknown) => Promise<Outcome>;
    select: (title: string, options: string[]) => Promise<string | undefined>;
    notify: (message: string, type?: string) => void;
  };
};

/**
 * Open the menu at a page and keep it open until it is closed, running each row's action between openings.
 * @param ctx a command's or shortcut's context
 * @param root the first page, or the pages to start at (the last one shown, ← going back through the others)
 * @param mode the key mode
 * @param settingsLook Pi's settings-list theme, when it can be had (the TUI's look)
 */
export async function openMenu(ctx: Ctx, root: Page | Frame[], mode: KeyMode, settingsLook?: () => Partial<Look> | undefined): Promise<void> {
  if (ctx.mode !== "tui" || !ctx.ui.custom) return selectMenu(ctx, Array.isArray(root) ? root[root.length - 1].page : root);
  let at: Page | Frame[] = root;
  for (;;) {
    const start = at;
    const outcome: Outcome = await ctx.ui.custom((tui, theme, keybindings, done) =>
      menuView(start, mode, tui, lookOf(theme, settingsLook?.()), keybindings, done));
    if (!outcome) return;
    try { await outcome.run(); } catch (e) { ctx.ui.notify(e instanceof Error ? e.message : String(e), "warning"); }
    at = outcome.frames;
  }
}

/**
 * The same pages in Pi's select dialog, for RPC and other front ends without the terminal UI: each row is an option
 * (with its value); choosing one changes, opens or runs it; Esc goes back.
 * @param ctx the context
 * @param page the page to show
 */
export async function selectMenu(ctx: Ctx, page: Page): Promise<void> {
  for (;;) {
    const rows = page.rows();
    const options = rows.map((r) => (r.value ? `${r.label}: ${r.value}${r.changed ? ` ${WORDS.changed}` : ""}` : r.label));
    const choice = await ctx.ui.select(page.title, options);
    const row = rows[options.indexOf(choice ?? "")];
    if (!row) return;
    if (row.locked) { ctx.ui.notify(`${row.label}: ${WORDS.locked(row.locked)}`, "info"); continue; }
    if (row.cycle) row.cycle(1);
    else if (row.open) await selectMenu(ctx, row.open());
    else if (row.run) {
      try { await row.run(); } catch (e) { ctx.ui.notify(e instanceof Error ? e.message : String(e), "warning"); }
    }
  }
}

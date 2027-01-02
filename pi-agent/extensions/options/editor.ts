/**
 * editor: COS's prompt editor, Pi's own (CustomEditor) with three additions.
 *  - The Options bar: ↓ on the prompt's last line, with no completion menu open and history not being browsed, gives
 *    the keyboard to the bar (bar.ts) until it is left (↑, Esc, Enter on an entry, or a key to type).
 *  - The key mode (the interface.keys setting): Emacs' extra keys (emacs.ts) or Vim's NORMAL and INSERT modes
 *    (vim.ts), applied to Pi's editor. Vim's mode shows in the prompt's bottom border. While a reply is being written,
 *    Esc stops it at once in either Vim mode, and so does Emacs' Ctrl+G (keyboard-quit).
 *  - Settings commands: Enter on a slash command asks onCommand first, which opens its Options page instead while
 *    "Use / commands for settings changes?" is off (commands.ts decides which commands those are).
 * Pasted text (a bracketed paste) always goes to Pi's editor as text, in every mode.
 *
 * The Vim and Emacs engines return a new buffer; setBuffer puts it in Pi's editor as one undo step. Pi's editor keeps
 * its lines and cursor in a field of its own (state), which setBuffer uses; with a Pi whose editor has none it falls
 * back to setText (the cursor then goes to the end).
 */
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { barKey, type BarState } from "./bar.ts";
import { emacsKey } from "./emacs.ts";
import type { KeyMode } from "./menu.ts";
import { freshVim, modeLabel, vimKey, type Buffer, type VimState } from "./vim.ts";

/** Keys as the terminal sends them. */
const DOWN = "\x1b[B", UP = "\x1b[A", ESC = "\x1b", PASTE_START = "\x1b[200~", PASTE_END = "\x1b[201~";
/** Pi's default undo key (Ctrl+-, which a terminal sends as Ctrl+_). */
const UNDO_KEY = "\x1f";

/** What the editor is told about COS: the bar, the key mode, and what to do with a typed slash command. */
export type EditorHooks = {
  bar: BarState;
  keyMode: () => KeyMode;
  /** A slash command about to be submitted: true when COS took it (opened its Options page), false to submit it. */
  onCommand: (text: string) => boolean;
  /** Whether a reply is being written (Esc in Vim's INSERT and Emacs' Ctrl+G then interrupt it at once). */
  busy?: () => boolean;
};

/** Pi's editor with the Options bar, the key modes and the settings commands. */
export class CosEditor extends CustomEditor {
  /** The Vim engine's state. */
  vim: VimState = freshVim();
  /** The editor is in a bracketed paste: every key is text until it ends. */
  private pasting = false;
  /** What COS tells the editor. */
  private hooks: EditorHooks;

  /**
   * @param tui Pi's TUI
   * @param theme Pi's editor theme
   * @param keybindings Pi's key bindings
   * @param hooks the bar, the key mode and the settings commands
   */
  constructor(tui: any, theme: any, keybindings: any, hooks: EditorHooks) {
    super(tui, theme, keybindings, { embedWorkingStatus: true });
    this.hooks = hooks;
  }

  /** The prompt's lines and cursor. */
  buffer(): Buffer {
    const c = this.getCursor();
    return { lines: this.getLines(), line: c.line, col: c.col };
  }

  /**
   * Put a buffer in Pi's editor as one undo step.
   * @param b the lines and cursor
   */
  setBuffer(b: Buffer): void {
    const self = this as any;
    const same = b.lines.join("\n") === this.getText();
    if (self.state && Array.isArray(self.state.lines)) {
      if (!same) self.pushUndoSnapshot?.();
      self.state.lines = b.lines.length ? [...b.lines] : [""];
      self.state.cursorLine = Math.max(0, Math.min(b.line, self.state.lines.length - 1));
      const col = Math.max(0, Math.min(b.col, self.state.lines[self.state.cursorLine].length));
      if (typeof self.setCursorCol === "function") self.setCursorCol(col); else self.state.cursorCol = col;
      self.lastAction = null;
      if (!same) this.onChange?.(this.getText());
    } else if (!same) this.setText(b.lines.join("\n"));
    this.tui.requestRender();
  }

  /** One step of Pi's undo (its own method; with a Pi without one, its undo key). */
  private undoOnce(): void {
    const self = this as any;
    if (typeof self.undo === "function") self.undo(); else super.handleInput(UNDO_KEY);
  }

  /** Whether history is being browsed (↑ went back to an earlier prompt). */
  private browsingHistory(): boolean {
    return ((this as any).historyIndex ?? -1) > -1;
  }

  /** Whether the cursor is on the prompt's last visual line (the last line of its text, as wrapped). */
  private onLastLine(): boolean {
    const self = this as any;
    if (typeof self.isOnLastVisualLine === "function") return self.isOnLastVisualLine();
    return this.getCursor().line === this.getLines().length - 1;
  }

  /** ↓ here goes to the bar: the last line, no completion menu, no history being browsed, and the bar on screen. */
  private downToBar(): boolean {
    return !this.isShowingAutocomplete() && !this.browsingHistory() && this.onLastLine() && this.hooks.bar.entries().length > 0;
  }

  /** Give the keyboard to the bar. */
  private focusBar(): void {
    this.hooks.bar.focused = true;
    this.hooks.bar.index = Math.min(this.hooks.bar.index, this.hooks.bar.entries().length - 1);
    this.hooks.bar.redraw();
  }

  /**
   * Follow a key: the bar's while it is focused, a paste as text, the key mode's keys, then Pi's editor.
   * @param data the key as the terminal sent it
   */
  handleInput(data: string): void {
    const mode = this.hooks.keyMode();
    if (this.hooks.bar.focused) {
      const r = barKey(this.hooks.bar, data, mode);
      this.hooks.bar.redraw();
      if (r !== "type") return;
    }
    if (this.pasting || data.includes(PASTE_START)) {
      this.pasting = !data.includes(PASTE_END) || data.lastIndexOf(PASTE_START) > data.lastIndexOf(PASTE_END);
      super.handleInput(data);
      return;
    }
    if (matchesKey(data, "enter") && !this.isShowingAutocomplete()) {
      const text = this.getText().trim();
      if (text.startsWith("/") && this.hooks.onCommand(text)) {
        this.addToHistory(text);
        this.setText("");
        return;
      }
    }
    if (mode === "vim") { this.vimInput(data); return; }
    if (mode === "emacs") {
      const step = emacsKey(this.buffer(), data);
      if (step) {
        if (step.buffer) this.setBuffer(step.buffer);
        if (step.undo) this.undoOnce();
        // Ctrl+G, Emacs' keyboard-quit: closes the completion menu, or stops the reply being written (as Esc does)
        if (step.cancel && (this.isShowingAutocomplete() || this.hooks.busy?.())) super.handleInput(ESC);
        if (step.send) this.handleInput(step.send);
        return;
      }
    }
    if (matchesKey(data, "down") && this.downToBar()) { this.focusBar(); return; }
    super.handleInput(data);
  }

  /**
   * A key in Vim mode: through the engine, then to Pi's editor, the bar or history as it says.
   * @param data the key
   */
  private vimInput(data: string): void {
    // an open completion menu keeps its keys (↑ ↓ Tab Enter Esc) in INSERT
    if (this.vim.mode === "insert" && this.isShowingAutocomplete() && !matchesKey(data, "escape")) { super.handleInput(data); return; }
    // while a reply is being written, Esc stops it at once, in INSERT too (the mode stays)
    if (matchesKey(data, "escape") && !this.isShowingAutocomplete() && this.hooks.busy?.()) { super.handleInput(data); return; }
    if (matchesKey(data, "down") && this.downToBar()) { this.focusBar(); return; }
    const step = vimKey(this.vim, this.buffer(), data);
    this.vim = step.state;
    if (step.buffer) this.setBuffer(step.buffer);
    if (step.pass !== undefined) super.handleInput(step.pass);
    if (step.undo) this.undoOnce();
    if (step.redoTo) this.setBuffer(step.redoTo);
    if (step.edge === "up") super.handleInput(UP);
    if (step.edge === "down") { if (this.browsingHistory()) super.handleInput(DOWN); else if (this.downToBar()) this.focusBar(); }
    for (const k of step.replay ?? []) this.handleInput(k);
    this.tui.requestRender();
  }

  /**
   * Pi's editor, with Vim's mode in the bottom border and no cursor while the bar has the keyboard.
   * @param width the columns to draw in
   * @returns the lines
   */
  render(width: number): string[] {
    const focused = this.focused;
    if (this.hooks.bar.focused) this.focused = false;
    const lines = super.render(width);
    this.focused = focused;
    if (this.hooks.keyMode() !== "vim" || !lines.length) return lines;
    const label = modeLabel(this.vim);
    const last = lines.length - 1;
    if (visibleWidth(lines[last]) >= label.length + 2) lines[last] = truncateToWidth(lines[last], width - label.length, "") + this.borderColor(label);
    return lines;
  }
}

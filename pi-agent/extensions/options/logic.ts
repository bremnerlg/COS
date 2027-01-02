/**
 * The Options extension's behaviour (wire), kept apart from index.ts so tests can run it with a fake Pi.
 *
 * In the TUI it puts in COS's prompt editor (editor.ts), the Options bar under it (bar.ts) and the slash-menu filter
 * (commands.ts), and opens the Options panel (panel.ts, drawn by menu.ts) from the bar, Alt+O, /options, or a settings
 * command typed while settings commands are off. Other extensions offer their pages on PAGE_EVENT at session start,
 * and their commands ask for them on OPEN_EVENT;
 * a change made anywhere is announced on SETTING_EVENT, and the bar is redrawn.
 * Outside the TUI only /options is there: it shows the same pages in Pi's select dialog. COS started with
 * COS_OPTIONS_PAGE=ID (OPEN_ENV) opens Options at that page.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { barWidget, type BarState, type Entry } from "./bar.ts";
import { commandOf, hidingSettings, settingsPageOf, WORDS as COMMAND_WORDS } from "./commands.ts";
import { CosEditor } from "./editor.ts";
import { openMenu, selectMenu, type Frame, type KeyMode, type Look } from "./menu.ts";
import { applyPiKeys } from "./pikeys.ts";
import { OPEN_EVENT, PAGE_EVENT, pageOf, rootPage, type Deps, type Offer } from "./panel.ts";
import { get, SETTING_EVENT, type Source } from "./settings.ts";
import { loadIdentity } from "../persona/identity.ts";

/** pi.events channel on which cartridges.ts announces each prompt's mode ({ mode, ... }). */
export const MODE_EVENT = "cos:mode";
/** The widget's key. */
export const WIDGET = "cos-options";
/** Marks that the bar has been used once, so its first-run hint is no longer shown. */
export const USED_FILE = process.env.COS_OPTIONS_USED_FILE || join(homedir(), ".local/state/cos/options-used");
/** The environment variable that opens Options at a page when COS starts (the COS panel on the desktop starts COS
 *  so for the pages only the terminal has, such as the Hugging Face browser). */
export const OPEN_ENV = "COS_OPTIONS_PAGE";
/** The shortcut that opens Options from anywhere. */
export const SHORTCUT = "alt+o";
/** The extension's words. */
export const WORDS = {
  button: "⚙ Options", firstHint: "↓ to reach Options", hint: "↓ options · alt+o",
  command: "Options: every COS setting in one place (also ↓ from the prompt, or Alt+O)", shortcut: "Open Options",
  chip: (name: string, mode: string) => `${name} · ${mode}`, auto: "auto",
};

/** The parts of Pi's extension API this extension uses. */
type Pi = {
  on(event: string, handler: (event: any, ctx: any) => unknown): void;
  events?: { emit(channel: string, data: unknown): void; on(channel: string, handler: (data: any) => void): unknown };
  registerCommand(name: string, spec: { description: string; handler: (args: string, ctx: any) => Promise<void> }): void;
  registerShortcut?(key: string, spec: { description: string; handler: (ctx: any) => Promise<void> | void }): void;
  setModel?(m: unknown): Promise<boolean>;
  setThinkingLevel?(l: string): void;
  getThinkingLevel?(): string;
};
/** What wire can be given instead of the real ones (tests). */
export type WireOptions = { from?: Source; piSettings?: string; usedFile?: string; settingsLook?: () => Partial<Look> | undefined;
  keysFile?: string; keysAddedFile?: string };

/**
 * Register Options with Pi.
 * @param pi Pi's extension API
 * @param options settings files and the look, for tests
 */
export function wire(pi: Pi, options: WireOptions = {}): void {
  const from = options.from ?? {};
  const usedFile = options.usedFile ?? USED_FILE;
  const offers = new Map<string, Offer>();
  const deps: Deps = { pi, offers, from, piSettings: options.piSettings };
  let ctxNow: any;                                                  // the session's context, for the bar and the editor
  let mode = "";                                                    // the last prompt's mode
  const pinnedMode = () => String(get("assistant.mode", from) ?? "auto");
  let redrawNow = () => undefined as void;
  let used = existsSync(usedFile);
  let bindings: { reload?: () => void } | undefined;                // Pi's key bindings, as the editor was given them
  // Pi's own dialogs follow the key mode too (pikeys.ts); Pi reloads its bindings when they change
  const syncPiKeys = () => {
    try { if (applyPiKeys(keyMode(), options.keysFile, options.keysAddedFile)) bindings?.reload?.(); } catch { /* Pi's own keys stay */ }
  };
  const keyMode = () => (get("interface.keys", from) as KeyMode) ?? "standard";

  pi.events?.on(PAGE_EVENT, (offer: Offer) => { if (offer?.id && typeof offer.page === "function") offers.set(offer.id, offer); });
  pi.events?.on(OPEN_EVENT, (d: { id?: string; ctx?: any }) => { const ctx = d?.ctx ?? ctxNow; if (ctx) void open(ctx, d?.id ?? "root"); });
  pi.events?.on(MODE_EVENT, (d: { mode?: string }) => { mode = d?.mode ?? mode; redrawNow(); });
  pi.events?.on(SETTING_EVENT, (d: { id?: string }) => {
    if (d?.id === "interface.bar" && ctxNow) showBar(ctxNow);
    if (d?.id === "interface.keys") syncPiKeys();
    redrawNow();
  });

  /** Remember that the bar was used (its first-run hint then gives way to the short one). */
  const markUsed = () => {
    if (used) return;
    used = true;
    try { mkdirSync(dirname(usedFile), { recursive: true }); writeFileSync(usedFile, ""); } catch { /* the hint stays: harmless */ }
  };

  const look = options.settingsLook ?? (() => { try { return getSettingsListTheme() as Partial<Look>; } catch { return undefined; } });

  /** Whether Options has a page of this id ("root" for the first page). */
  const hasPage = (ctx: any, id: string) => !!pageOf(id, ctx, deps);

  /**
   * Open Options at a page, with the first page under it (← goes back to it), until it is closed.
   * @param ctx the context to open it in
   * @param id the page's id ("root" for the first page)
   */
  const open = async (ctx: any, id = "root"): Promise<void> => {
    const build = pageOf(id, ctx, deps);
    if (!build) return;
    markUsed();
    const root = rootPage(ctx, deps);
    const at = id === "root" ? root : build();
    if (ctx.mode !== "tui" || !ctx.ui.custom) { await selectMenu(ctx, at); return; }
    const frame = (page: Frame["page"]): Frame => ({ page, selected: 0, top: 0, query: "" });
    await openMenu(ctx, id === "root" ? [frame(root)] : [frame(root), frame(at)], keyMode(), look);
    redrawNow();
  };

  /** The bar's entries: the Options button, then the chips when they are on (a chip with nothing to say, such as
   *  the downloads' when none runs, is left out). */
  const entries = (): Entry[] => {
    const list: Entry[] = [{ id: "options", text: () => WORDS.button, open: () => void open(ctxNow) }];
    if (!get("interface.chips", from)) return list;
    list.push({
      id: "assistant",
      text: () => {
        const name = loadIdentity(ctxNow?.model?.id).name || ctxNow?.model?.id || "";
        const pin = pinnedMode();
        return WORDS.chip(name, pin !== "auto" ? pin : mode || WORDS.auto);
      },
      open: () => void open(ctxNow, "group:assistant"),
    });
    for (const o of offers.values()) if (o.chip?.()) list.push({ id: o.id, text: o.chip, open: () => void open(ctxNow, o.id) });
    return list;
  };
  const bar: BarState = {
    entries, focused: false, index: 0,
    hint: () => (!get("interface.hints", from) ? "" : used ? WORDS.hint : WORDS.firstHint),
    redraw: () => redrawNow(),
  };

  /** Show the bar (or take it away, when interface.bar is off). */
  const showBar = (ctx: any) => {
    if (!get("interface.bar", from)) { bar.focused = false; ctx.ui.setWidget(WIDGET, undefined); return; }
    ctx.ui.setWidget(WIDGET, (tui: any, theme: any) => {
      redrawNow = () => tui.requestRender();
      return barWidget(bar, theme);
    }, { placement: "belowEditor" });
  };

  /**
   * A slash command typed at the prompt: a settings command, while they are off, opens its page instead.
   * @param text the prompt
   * @returns whether it was taken
   */
  const onCommand = (text: string): boolean => {
    const typed = commandOf(text);
    if (!typed || get("interface.slashSettings", from)) return false;
    const page = settingsPageOf(typed);
    if (!page || !hasPage(ctxNow, page)) return false;
    void open(ctxNow, page);
    if (typed.args) ctxNow.ui.notify(COMMAND_WORDS.opened(text.trim()), "info");
    return true;
  };

  pi.on("session_start", async (_e, ctx) => {
    ctxNow = ctx;
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    ctx.ui.setEditorComponent((tui: any, theme: any, keybindings: any) => {
      bindings = keybindings;
      syncPiKeys();
      const busy = () => { try { return ctxNow?.isIdle?.() === false; } catch { return false; } };
      return new CosEditor(tui, theme, keybindings, { bar, keyMode, onCommand, busy });
    });
    ctx.ui.addAutocompleteProvider((current: any) => hidingSettings(current, () => !get("interface.slashSettings", from)));
    showBar(ctx);
    // asked for a page: opened once, and the variable dropped so what COS starts does not open it again
    const page = process.env[OPEN_ENV];
    delete process.env[OPEN_ENV];
    if (page) void open(ctx, page);
  });
  pi.on("model_select", async () => { redrawNow(); });

  pi.registerCommand("options", {
    description: WORDS.command,
    handler: async (_args, ctx) => { ctxNow ??= ctx; await open(ctx); },
  });
  pi.registerShortcut?.(SHORTCUT, { description: WORDS.shortcut, handler: (ctx) => { void open(ctx ?? ctxNow); } });
}

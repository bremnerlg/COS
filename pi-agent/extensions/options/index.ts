/**
 * options: every COS setting in one place, the Options panel, reached from the Options bar under the prompt (↓ then
 * Enter), Alt+O or /options. It also gives the prompt its editing keys (Standard, Emacs or Vim) and keeps settings
 * commands out of the slash menu unless "Use / commands for settings changes?" is on.
 *
 *   settings.ts   the settings store (~/.config/cos/settings.json) over the schema (cartridges/lib/settings.json)
 *   menu.ts       the menu every COS page is drawn with: keys for each key mode, search, remote search
 *   panel.ts      the panel's pages: groups from the schema, Pi's model and thinking, pages other extensions offer
 *   bar.ts        the Options bar          editor.ts   the prompt editor (the bar, the key modes, settings commands)
 *   vim.ts        Vim's NORMAL mode        emacs.ts    Emacs' extra keys
 *   commands.ts   which commands are settings, and the slash-menu filter
 * The behaviour lives in logic.ts (wire).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wire } from "./logic.ts";

/** Register the Options extension with Pi. */
export default function (pi: ExtensionAPI) {
  wire(pi as any);
}

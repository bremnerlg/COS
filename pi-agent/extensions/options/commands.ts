/**
 * commands: which slash commands are settings, and what becomes of them while "Use / commands for settings changes?"
 * (interface.slashSettings) is off, as it is by default.
 *
 *   directives        /research Q, /ask Q, /train bad WHY, /pref add RULE, ... : always offered, always run
 *   COS settings      /options /mode /temperature /name /voice /source /models, /lookup alone, /pref list|on|off|test,
 *                     /train status|list|forget : left out of the slash menu; typed anyway, the command opens its page
 *                     of the Options panel (with a one-line hint when it had arguments)
 *   Pi settings       /settings /model /thinking /scoped-models : left out of the slash menu only (Pi runs them itself)
 *
 * With the setting on, every command is offered and runs as typed. A settings command whose page is not there (a
 * page nobody offers) also runs as typed. Outside the TUI (cos -p, RPC) there is no prompt editor, so every command
 * runs as typed there.
 */

/** A COS settings command: the Options page it opens, and (for commands that are also directives) the first words
 *  that make it a settings command ("" for the command alone). */
export type SettingsCommand = { page: string; subs?: string[] };
/** The COS settings commands. */
export const SETTINGS_COMMANDS: Record<string, SettingsCommand> = {
  options: { page: "root" },
  mode: { page: "group:assistant" },
  temperature: { page: "assistant.temperature" },
  name: { page: "assistant.names" },
  voice: { page: "voice.settings" },
  source: { page: "lookup.sources" },
  models: { page: "models.local" },
  lookup: { page: "group:lookup", subs: [""] },                           // /lookup status and stop are services
  pref: { page: "group:training", subs: ["list", "on", "off", "test"] },
  train: { page: "group:training", subs: ["status", "list", "forget"] },
};
/** Pi's own settings commands. */
export const PI_SETTINGS_COMMANDS = new Set(["settings", "model", "thinking", "scoped-models"]);
/** The hint shown when a settings command with arguments opened its page instead. */
export const WORDS = {
  opened: (typed: string) => `${typed} opened its Options page: settings commands are off (Options › Interface › Use / commands for settings changes?).`,
};

/** A prompt read as a command: its name and its arguments. */
export type Typed = { name: string; args: string };

/**
 * A prompt as a command.
 * @param text the prompt
 * @returns its name (lower case, no slash) and arguments, or undefined when it is not a slash command
 */
export function commandOf(text: string): Typed | undefined {
  const m = /^\/([a-z][\w:-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return m ? { name: m[1].toLowerCase(), args: (m[2] ?? "").trim() } : undefined;
}

/**
 * The Options page a typed command opens while settings commands are off.
 * @param typed the command
 * @returns the page's id, or undefined for a command that runs as typed
 */
export function settingsPageOf(typed: Typed): string | undefined {
  const c = SETTINGS_COMMANDS[typed.name];
  if (!c) return undefined;
  if (!c.subs) return c.page;
  const first = typed.args.split(/\s+/)[0].toLowerCase();
  return c.subs.includes(first) ? c.page : undefined;
}

/** Whether a command name is left out of the slash menu (the whole command is a setting). */
export const hiddenName = (name: string) => PI_SETTINGS_COMMANDS.has(name) || (!!SETTINGS_COMMANDS[name] && !SETTINGS_COMMANDS[name].subs);

/** The parts of an autocomplete provider the wrapper uses (pi-tui's AutocompleteProvider). */
type Provider = {
  triggerCharacters?: string[];
  getSuggestions(lines: string[], line: number, col: number, options: { signal: AbortSignal; force?: boolean }): Promise<{ items: Array<{ value: string; label: string }>; prefix: string } | null>;
  applyCompletion(lines: string[], line: number, col: number, item: unknown, prefix: string): { lines: string[]; cursorLine: number; cursorCol: number };
  shouldTriggerFileCompletion?(lines: string[], line: number, col: number): boolean;
};

/**
 * Wrap Pi's slash-menu provider so that, while hide() is true, settings commands are left out: the commands that are
 * settings as a whole, and the settings words of commands that are also directives (/pref list, /train status).
 * @param current the provider to wrap
 * @param hide whether settings commands are hidden now (interface.slashSettings off)
 * @returns the wrapped provider
 */
export function hidingSettings(current: Provider, hide: () => boolean): Provider {
  const wrapped: Provider = {
    triggerCharacters: current.triggerCharacters,
    getSuggestions: async (lines, line, col, options) => {
      const found = await current.getSuggestions(lines, line, col, options);
      if (!found || !hide()) return found;
      const before = (lines[line] ?? "").slice(0, col).trimStart();
      if (!before.startsWith("/")) return found;
      const space = before.indexOf(" ");
      let items = found.items;
      if (space < 0) items = items.filter((i) => !hiddenName(i.value.replace(/^\//, "")));
      else {
        const subs = SETTINGS_COMMANDS[before.slice(1, space).toLowerCase()]?.subs;
        if (subs) items = items.filter((i) => !subs.includes(i.value.split(/\s+/)[0].toLowerCase()));
      }
      return items.length ? { ...found, items } : null;
    },
    applyCompletion: (lines, line, col, item, prefix) => current.applyCompletion(lines, line, col, item, prefix),
  };
  if (current.shouldTriggerFileCompletion) wrapped.shouldTriggerFileCompletion = (l, n, c) => current.shouldTriggerFileCompletion!(l, n, c);
  return wrapped;
}

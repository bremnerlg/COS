/**
 * panel: the Options panel's pages, built from the settings schema (cartridges/lib/settings.json) and from the pages
 * other extensions offer.
 *
 *   Options                       one row per group, then "Reset everything"; searching finds any setting
 *   ├ Assistant & modes           the group's settings (toggles and choices change on Enter, numbers ask for a value)
 *   │  ├ Default assistant        a page: Pi's models (built in here)
 *   │  ├ Mode tuning              a page of settings of its own (the settings whose group is "assistant.modes")
 *   │  └ Temperature, names ...   pages other extensions offer
 *   ├ ...
 *   └ Reset everything
 *
 * A setting of type "page" opens the page of the same id: a group of settings of that id, a page built in here
 * (assistant.default, assistant.thinking), or a page another extension offers on PAGE_EVENT (sources, voice, models,
 * names, temperature). A page nobody offers is left out (the voice extension is optional). Each page is built when it
 * is opened, so it always shows the current values.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Page, Row } from "./menu.ts";
import { change, forcedBy, get, isChanged, loadSchema, reset, SETTING_EVENT, valueText, type Setting, type Source } from "./settings.ts";

/** pi.events channel on which extensions offer pages: an Offer. */
export const PAGE_EVENT = "cos:options-page";
/** pi.events channel on which a command asks Options to open a page: { id, ctx } (the command's context). */
export const OPEN_EVENT = "cos:options-open";
/** Pi's own folder, where its settings.json keeps the default model and thinking level. */
export const PI_SETTINGS_FILE = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".local/share/cos/agent"), "settings.json");
/** Pi's thinking levels, lowest first. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
/** The panel's words. */
export const WORDS = {
  title: "Options",
  applies: { now: "applies now", "next prompt": "applies from the next prompt", "next conversation": "applies from the next conversation",
    "next start": "applies when COS next starts", "next training": "applies from the next training run" } as Record<string, string>,
  resetGroup: "Reset this page", resetAll: "Reset everything",
  resetGroupHelp: "Every setting on this page back to its default (pages of their own keep theirs).",
  resetAllHelp: "Every setting in Options back to its default (sources, voice, names and temperature keep theirs).",
  confirmReset: (what: string) => `Put ${what} back to the defaults?`,
  resetDone: (n: number) => (n ? `${n} setting${n > 1 ? "s" : ""} back to the default.` : "Everything was at its default already."),
  numberPrompt: (s: Setting) => `${s.label}: ${s.min ?? "…"} to ${s.max ?? "…"}${s.default === null ? ", empty for none" : ", empty for the default"}`,
  notNumber: (text: string) => `${text} is not a number.`,
  defaultAssistant: "Default assistant", defaultHelp: "Enter: use it now and for every new conversation.",
  isDefault: "default", inUse: "in use", noModels: "No assistants are set up (cos-doctor finds why).",
  thinking: "Thinking level", thinkingHelp: "Enter: use it now and in every new conversation.",
  thinkingLabels: { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "extra high" } as Record<string, string>,
};

/** A page an extension offers: its id (a page setting's id names it), how to build it, and optionally the current
 *  value its row shows and a chip for the bar (both asked each time they are drawn). */
export type Offer = { id: string; page: (ctx: any) => Page; value?: () => string; chip?: () => string };
/** What the panel needs: Pi (for events, models and thinking), the offered pages, and where settings come from. */
export type Deps = {
  pi: { events?: { emit(channel: string, data: unknown): void }; setModel?(m: unknown): Promise<boolean>; setThinkingLevel?(l: string): void; getThinkingLevel?(): string };
  offers: Map<string, Offer>;
  from?: Source;
  piSettings?: string;
};

/**
 * Pi's settings file as an object, or {} when it is missing or broken.
 * @param file the path
 */
function readPiSettings(file: string): Record<string, unknown> {
  try { const v = JSON.parse(readFileSync(file, "utf8")); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

/**
 * Change fields of Pi's settings file, keeping the rest, written whole through a temporary file (Pi merges only the
 * fields it changed itself when it saves, so these stay).
 * @param fields the fields and their values
 * @param file the path
 */
export function writePiSettings(fields: Record<string, unknown>, file = PI_SETTINGS_FILE): void {
  const next = { ...readPiSettings(file), ...fields };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  renameSync(tmp, file);
}

/**
 * The row of one setting.
 * @param s the setting
 * @param ctx the context of the command or shortcut that opened Options (for its dialogs)
 * @param deps what the panel needs
 * @returns the row, or undefined for a page setting whose page nobody offers
 */
export function settingRow(s: Setting, ctx: any, deps: Deps): Row | undefined {
  const from = deps.from ?? {};
  const help = [s.help, WORDS.applies[s.applies] ?? ""].filter(Boolean).join(" · ");
  const base = { id: s.id, label: s.label, help, keywords: `${s.id} ${s.group}` };
  if (s.type === "page") {
    const id = s.page ?? s.id;
    const open = pageOf(id, ctx, deps);
    return open ? { ...base, open, value: pageValue(id, deps) } : undefined;
  }
  const value = get(s.id, from);
  const row: Row = { ...base, value: valueText(s, value, s.id.startsWith("mode.") ? "the mode's own" : "none"), changed: isChanged(s.id, from) };
  const locked = forcedBy(s.id, from);
  if (locked) return { ...row, locked };
  const save = (v: unknown) => {
    const why = change(deps.pi.events, s.id, v, from);
    if (why) ctx.ui.notify(why, "warning");
  };
  if (s.type === "toggle" || s.type === "choice") {
    row.cycle = (step) => {
      const values = s.type === "toggle" ? [false, true] : s.values ?? [];
      const i = values.indexOf(get(s.id, from) as never);
      save(values[(i + step + values.length) % values.length]);
    };
    return row;
  }
  row.run = async () => {
    const shown = value === null || value === undefined ? "" : String(value);
    const text: string | undefined = await ctx.ui.input(WORDS.numberPrompt(s), shown);
    if (text === undefined) return;
    const t = text.trim();
    if (!t) { save(null); return; }                                  // empty: none, or the default (settings.ts set)
    if (s.type === "number") {
      const n = Number(t);
      if (!Number.isFinite(n)) { ctx.ui.notify(WORDS.notNumber(t), "warning"); return; }
      save(n);
    } else save(t);
  };
  return row;
}

/**
 * What a page's row shows as its value: the offer's, or Pi's default model or thinking level for the pages built in.
 * @param id the page's id
 * @param deps what the panel needs
 * @returns the text, or undefined for none
 */
function pageValue(id: string, deps: Deps): string | undefined {
  const offered = deps.offers.get(id)?.value;
  if (offered) return offered();
  const pi = readPiSettings(deps.piSettings ?? PI_SETTINGS_FILE);
  if (id === "assistant.default" && typeof pi.defaultModel === "string") return pi.defaultModel;
  if (id === "assistant.thinking" && typeof pi.defaultThinkingLevel === "string") return WORDS.thinkingLabels[pi.defaultThinkingLevel] ?? pi.defaultThinkingLevel;
  return undefined;
}

/**
 * A page of settings: those of one group (or sub-group), then a row that resets them.
 * @param id the group's id ("assistant", or "assistant.modes")
 * @param title the page's title
 * @param ctx the opening context
 * @param deps what the panel needs
 * @returns the page
 */
export function settingsPage(id: string, title: string, ctx: any, deps: Deps): Page {
  const from = deps.from ?? {};
  const members = () => loadSchema(from.schema).settings.filter((s) => s.group === id);
  return {
    id: `group:${id}`,
    title,
    rows: () => {
      const rows = members().map((s) => settingRow(s, ctx, deps)).filter((r): r is Row => !!r);
      const ids = members().filter((s) => s.type !== "page").map((s) => s.id);
      if (ids.length) rows.push(resetRow(`reset:${id}`, WORDS.resetGroup, WORDS.resetGroupHelp, title, ids, ctx, deps));
      return rows;
    },
  };
}

/**
 * The row that puts settings back to their defaults, after asking.
 * @param id the row's id
 * @param label its label
 * @param help its description
 * @param what what is reset, for the question
 * @param ids the settings
 * @param ctx the opening context
 * @param deps what the panel needs
 */
function resetRow(id: string, label: string, help: string, what: string, ids: string[], ctx: any, deps: Deps): Row {
  return {
    id, label, help,
    run: async () => {
      if (!(await ctx.ui.confirm(label, WORDS.confirmReset(what)))) return;
      const from = deps.from ?? {};
      const done = reset(ids, from);
      for (const s of done) deps.pi.events?.emit(SETTING_EVENT, { id: s, value: get(s, from) });
      ctx.ui.notify(WORDS.resetDone(done.length), "info");
    },
  };
}

/**
 * How to open the page of an id: a group of settings, a page built in here, or an offered page.
 * @param id the page's id
 * @param ctx the opening context
 * @param deps what the panel needs
 * @returns a function that builds the page, or undefined when there is no such page
 */
export function pageOf(id: string, ctx: any, deps: Deps): (() => Page) | undefined {
  const schema = loadSchema(deps.from?.schema);
  if (id === "root") return () => rootPage(ctx, deps);
  const groupId = id.startsWith("group:") ? id.slice(6) : id;
  const group = schema.groups.find((g) => g.id === groupId);
  if (group) return () => settingsPage(group.id, group.label, ctx, deps);
  const offer = deps.offers.get(id);
  if (offer) return () => offer.page(ctx);
  if (id === "assistant.default") return () => defaultAssistantPage(ctx, deps);
  if (id === "assistant.thinking") return () => thinkingPage(deps);
  if (schema.settings.some((s) => s.group === id)) {
    const title = schema.settings.find((s) => s.id === id)?.label ?? id;
    return () => settingsPage(id, title, ctx, deps);
  }
  return undefined;
}

/**
 * The first page: a row per group that has something to show, then "Reset everything". Its search covers every
 * setting of every group, so "strictness" or "vim" finds its row from the top.
 * @param ctx the opening context
 * @param deps what the panel needs
 * @returns the page
 */
export function rootPage(ctx: any, deps: Deps): Page {
  const from = deps.from ?? {};
  const schema = () => loadSchema(from.schema);
  return {
    id: "root",
    title: WORDS.title,
    rows: () => {
      const rows: Row[] = [];
      for (const g of schema().groups) {
        const page = settingsPage(g.id, g.label, ctx, deps);
        if (!page.rows().some((r) => !r.id.startsWith("reset:"))) continue;
        rows.push({ id: `group:${g.id}`, label: g.label, help: g.help, keywords: g.id, open: () => page });
      }
      const ids = schema().settings.filter((s) => s.type !== "page").map((s) => s.id);
      rows.push(resetRow("reset:all", WORDS.resetAll, WORDS.resetAllHelp, "every setting", ids, ctx, deps));
      return rows;
    },
    searchRows: () => {
      const groups = new Map(schema().groups.map((g) => [g.id, g.label]));
      const labelOf = (group: string) => groups.get(group) ?? schema().settings.find((s) => s.id === group)?.label ?? group;
      return schema().settings.map((s) => settingRow(s, ctx, deps)).filter((r): r is Row => !!r)
        .map((r) => {
          const s = schema().settings.find((x) => x.id === r.id)!;
          return { ...r, keywords: `${r.keywords ?? ""} ${labelOf(s.group)}` };
        });
    },
  };
}

/**
 * The Default assistant page: every model Pi can use; Enter makes it the one in use and Pi's default.
 * @param ctx the opening context (its modelRegistry and model)
 * @param deps what the panel needs
 */
export function defaultAssistantPage(ctx: any, deps: Deps): Page {
  const file = deps.piSettings ?? PI_SETTINGS_FILE;
  return {
    id: "assistant.default",
    title: WORDS.defaultAssistant,
    empty: WORDS.noModels,
    rows: () => {
      const pi = readPiSettings(file);
      const models: any[] = (() => { try { return ctx.modelRegistry?.getAvailable?.() ?? []; } catch { return []; } })();
      return models.map((m) => {
        const isDefault = pi.defaultModel === m.id && (!pi.defaultProvider || pi.defaultProvider === m.provider);
        const inUse = ctx.model?.id === m.id && ctx.model?.provider === m.provider;
        return {
          id: `model:${m.provider}/${m.id}`,
          label: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id,
          value: [isDefault ? WORDS.isDefault : "", inUse ? WORDS.inUse : ""].filter(Boolean).join(", "),
          help: WORDS.defaultHelp,
          keywords: m.provider,
          run: async () => {
            writePiSettings({ defaultProvider: m.provider, defaultModel: m.id }, file);
            if (!inUse) await deps.pi.setModel?.(m);
          },
        };
      });
    },
  };
}

/**
 * The Thinking level page: Pi's levels; Enter uses it now and makes it Pi's default.
 * @param deps what the panel needs
 */
export function thinkingPage(deps: Deps): Page {
  const file = deps.piSettings ?? PI_SETTINGS_FILE;
  return {
    id: "assistant.thinking",
    title: WORDS.thinking,
    rows: () => {
      const saved = readPiSettings(file).defaultThinkingLevel;
      const now = deps.pi.getThinkingLevel?.();
      return THINKING_LEVELS.map((l) => ({
        id: `thinking:${l}`,
        label: WORDS.thinkingLabels[l] ?? l,
        value: [saved === l ? WORDS.isDefault : "", now === l ? WORDS.inUse : ""].filter(Boolean).join(", "),
        help: WORDS.thinkingHelp,
        cycle: () => { writePiSettings({ defaultThinkingLevel: l }, file); deps.pi.setThinkingLevel?.(l); },
      }));
    },
  };
}

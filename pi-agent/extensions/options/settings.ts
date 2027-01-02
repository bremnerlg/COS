/**
 * settings: COS's settings, read and written in one place. The schema (cartridges/lib/settings.json, installed in
 * ~/.local/share/cartridges/lib) lists every setting with its type, values and default; the person's changes are kept
 * in SETTINGS_FILE (~/.config/cos/settings.json), which holds only the values that differ from the defaults.
 *
 * A value is always valid: a missing or broken file, an unknown id or a value the schema does not allow reads as the
 * default, so a bad settings file never breaks COS (problems() names the bad entries for cos-doctor). A setting with
 * an environment variable (its schema "env") follows that variable whenever it is set, whatever the file says.
 * The file is written beside itself and renamed, so a reader never sees half of it. cossettings.py is the Python twin.
 *
 * Every extension reads settings through get(), which re-reads the files only when they change (it is called for each
 * model request). The Options panel changes them with change(), which also tells the other extensions (SETTING_EVENT).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Where the schema is looked for: COS_SETTINGS_SCHEMA, the installed copy, then the repository's (run from it). */
const SCHEMA_PLACES = [
  process.env.COS_SETTINGS_SCHEMA ?? "",
  join(homedir(), ".local/share/cartridges/lib/settings.json"),
  join(import.meta.dirname ?? ".", "../../../cartridges/lib/settings.json"),
];
/** The schema in use: the first of SCHEMA_PLACES that exists. */
export const SCHEMA_FILE = SCHEMA_PLACES.find((p) => p && existsSync(p)) ?? SCHEMA_PLACES[1];
/** The person's changed values. */
export const SETTINGS_FILE = process.env.COS_SETTINGS_FILE || join(homedir(), ".config/cos/settings.json");
/** pi.events channel for a change: { id, value } (value undefined after a reset). */
export const SETTING_EVENT = "cos:setting";
/** The kinds of setting. A page is a row that opens a page of its own (its values are kept elsewhere). */
export const TYPES = ["toggle", "choice", "number", "text", "page"] as const;
/** The longest text value kept. */
const MAX_TEXT = 500;

/** A group of settings: one entry of the Options panel's first page. */
export type Group = { id: string; label: string; help: string };
/** An environment variable that decides a toggle when set: the value `off` turns it off, any other value on. */
export type EnvSwitch = { name: string; off: string };
/** One setting, as the schema describes it. A default of null means "none": the thing it overrides keeps its own. */
export type Setting = {
  id: string; group: string; label: string; help: string; type: (typeof TYPES)[number]; applies: string;
  values?: string[]; labels?: string[]; min?: number; max?: number; step?: number;
  default?: unknown; env?: EnvSwitch; page?: string;
};
/** The schema: the groups in order, and every setting. */
export type Schema = { groups: Group[]; settings: Setting[] };
/** Where settings come from, so tests can use their own files and environment. */
export type Source = { schema?: string; file?: string; env?: Record<string, string | undefined> };

/** Files read once per change: their modification time and size, and what they held. */
const fileCache = new Map<string, { mtimeMs: number; size: number; value: unknown }>();

/**
 * A JSON file's content, re-read only when its modification time or size changes.
 * @param file the path
 * @returns the parsed content, or undefined when the file is missing or is not JSON
 */
function readJson(file: string): unknown {
  let mtimeMs: number, size: number;
  try { const st = statSync(file); mtimeMs = st.mtimeMs; size = st.size; } catch { fileCache.delete(file); return undefined; }
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.value;
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, "utf8")); } catch { value = undefined; }
  fileCache.set(file, { mtimeMs, size, value });
  return value;
}

/**
 * The schema of every setting.
 * @param file the schema file (SCHEMA_FILE)
 * @returns the groups and settings; none when the file is missing or broken (every setting then reads as unknown)
 */
export function loadSchema(file = SCHEMA_FILE): Schema {
  const doc = readJson(file) as Partial<Schema> | undefined;
  const settings = Array.isArray(doc?.settings) ? doc!.settings.filter((s) => s && typeof s.id === "string" && (TYPES as readonly string[]).includes(s.type)) : [];
  return { groups: Array.isArray(doc?.groups) ? doc!.groups : [], settings };
}

/**
 * The setting an id names.
 * @param id the setting's id
 * @param schema the schema
 * @returns the setting, or undefined for an unknown id
 */
export function settingOf(id: string, schema = loadSchema()): Setting | undefined {
  return schema.settings.find((s) => s.id === id);
}

/**
 * Whether a value is one the setting allows. null is allowed where the default is null (the "none" of an override).
 * @param s the setting
 * @param value the value
 * @returns true when the value is valid for s
 */
export function validate(s: Setting, value: unknown): boolean {
  if (value === null) return s.default === null;
  switch (s.type) {
    case "toggle": return typeof value === "boolean";
    case "choice": return typeof value === "string" && (s.values ?? []).includes(value);
    case "number": return typeof value === "number" && Number.isFinite(value) && (s.min === undefined || value >= s.min) && (s.max === undefined || value <= s.max);
    case "text": return typeof value === "string" && value.length <= MAX_TEXT;
    default: return false;                                            // a page keeps its values elsewhere
  }
}

/**
 * The values saved in the settings file (valid or not).
 * @param file the settings file
 * @returns id -> value; empty when the file is missing or broken
 */
export function storedValues(file = SETTINGS_FILE): Record<string, unknown> {
  const doc = readJson(file);
  return doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {};
}

/**
 * The value an environment variable forces on a setting.
 * @param s the setting
 * @param env the environment
 * @returns the forced value, or undefined when the setting has no variable or it is not set
 */
export function envValue(s: Setting, env: Record<string, string | undefined> = process.env): unknown {
  if (!s.env) return undefined;
  const v = env[s.env.name];
  if (v === undefined || v === "") return undefined;
  return v !== s.env.off;
}

/**
 * A setting's value: the environment's when it forces one, else the saved value when valid, else the default.
 * @param id the setting's id
 * @param from the schema, settings file and environment to read (the installed ones by default)
 * @returns the value, or undefined for an unknown id
 */
export function get(id: string, from: Source = {}): unknown {
  const s = settingOf(id, loadSchema(from.schema));
  if (!s) return undefined;
  const forced = envValue(s, from.env ?? process.env);
  if (forced !== undefined) return forced;
  const stored = storedValues(from.file)[id];
  return stored !== undefined && validate(s, stored) ? stored : s.default;
}

/**
 * Whether a setting differs from its default (the panel marks it).
 * @param id the setting's id
 * @param from where settings come from
 * @returns true when its value is not the default
 */
export function isChanged(id: string, from: Source = {}): boolean {
  const s = settingOf(id, loadSchema(from.schema));
  return !!s && JSON.stringify(get(id, from)) !== JSON.stringify(s.default ?? null);
}

/**
 * The environment variable that decides a setting at the moment, or "" when none does (the panel locks its row).
 * @param id the setting's id
 * @param from where settings come from
 * @returns the variable's name, or ""
 */
export function forcedBy(id: string, from: Source = {}): string {
  const s = settingOf(id, loadSchema(from.schema));
  return s && envValue(s, from.env ?? process.env) !== undefined ? s.env!.name : "";
}

/**
 * Write the saved values at once (beside the file, then renamed), dropping the ones equal to their default.
 * @param values id -> value
 * @param schema the schema
 * @param file the settings file
 */
function writeValues(values: Record<string, unknown>, schema: Schema, file: string): void {
  const kept = Object.fromEntries(Object.entries(values).filter(([id, v]) => {
    const s = settingOf(id, schema);
    return !s || JSON.stringify(v) !== JSON.stringify(s.default ?? null);  // an unknown id is kept (a newer COS's)
  }).sort(([a], [b]) => a.localeCompare(b)));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(kept, null, 1) + "\n");
  renameSync(`${file}.tmp`, file);
}

/**
 * Save a setting's value.
 * @param id the setting's id
 * @param value the new value; null is "none" where the default is null, else the default (the saved value goes)
 * @param from where settings come from
 * @returns "" when saved, else why not (an unknown id, a value the setting does not allow, a page)
 */
export function set(id: string, value: unknown, from: Source = {}): string {
  const schema = loadSchema(from.schema);
  const s = settingOf(id, schema);
  if (!s) return `no setting called ${id}`;
  if (value === null) value = s.default ?? null;
  if (!validate(s, value)) return `${s.label}: ${JSON.stringify(value)} is not allowed`;
  writeValues({ ...storedValues(from.file), [id]: value }, schema, from.file ?? SETTINGS_FILE);
  return "";
}

/**
 * Put settings back to their defaults.
 * @param ids the settings' ids; all of them when empty
 * @param from where settings come from
 * @returns the ids that had a saved value
 */
export function reset(ids: string[] = [], from: Source = {}): string[] {
  const schema = loadSchema(from.schema);
  const stored = storedValues(from.file);
  const gone = Object.keys(stored).filter((id) => (ids.length ? ids.includes(id) : !!settingOf(id, schema)));
  if (gone.length) writeValues(Object.fromEntries(Object.entries(stored).filter(([id]) => !gone.includes(id))), schema, from.file ?? SETTINGS_FILE);
  return gone;
}

/**
 * The saved entries COS ignores, for cos-doctor: unknown ids and values the schema does not allow.
 * @param from where settings come from
 * @returns one line per bad entry
 */
export function problems(from: Source = {}): string[] {
  const schema = loadSchema(from.schema);
  return Object.entries(storedValues(from.file)).flatMap(([id, v]) => {
    const s = settingOf(id, schema);
    if (!s) return [`${id}: no such setting (ignored)`];
    return validate(s, v) ? [] : [`${id}: ${JSON.stringify(v)} is not allowed (the default is used)`];
  });
}

/**
 * A value as the panel shows it: a choice's label, on/off, a number, or the "none" text for null.
 * @param s the setting
 * @param value its value
 * @param none what null shows as
 * @returns the text
 */
export function valueText(s: Setting, value: unknown, none = "the mode's own"): string {
  if (value === null || value === undefined) return none;
  if (s.type === "toggle") return value ? "on" : "off";
  if (s.type === "choice") return s.labels?.[(s.values ?? []).indexOf(String(value))] ?? String(value);
  return String(value);
}

/**
 * The next value of a toggle or choice (Enter on its row), wrapping round.
 * @param s the setting
 * @param value its current value
 * @param step 1 for the next value, -1 for the previous one
 * @returns the value after it
 */
export function nextValue(s: Setting, value: unknown, step = 1): unknown {
  if (s.type === "toggle") return !value;
  const values = s.values ?? [];
  if (s.type !== "choice" || !values.length) return value;
  const i = values.indexOf(String(value));
  return values[(i + step + values.length) % values.length];
}

/** The part of Pi's event bus change() uses. */
type Events = { emit(channel: string, data: unknown): void } | undefined;

/**
 * Save a setting and tell the other extensions (SETTING_EVENT), as the Options panel does.
 * @param events Pi's event bus (pi.events)
 * @param id the setting's id
 * @param value its new value (null: see set)
 * @param from where settings come from
 * @returns "" when saved, else why not
 */
export function change(events: Events, id: string, value: unknown, from: Source = {}): string {
  const why = set(id, value, from);
  if (!why) events?.emit(SETTING_EVENT, { id, value: get(id, from) });
  return why;
}

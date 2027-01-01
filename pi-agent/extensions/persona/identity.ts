/**
 * identity: each model's name and the language style, kept in ~/.config/cos/agent.json ({"names": {model id: name},
 * "style": "..."}; /name in Pi renames the model in use). Every model in the picker ships with a name, so the
 * assistant answers to the name of the model that is loaded. The persona extension tells the model its name and the
 * style; the voice extension listens for the name as the wake word. A missing or broken file means the shipped names
 * and the default style.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const IDENTITY_FILE = process.env.COS_AGENT_FILE || join(homedir(), ".config/cos/agent.json");
export const DEFAULT_STYLE =
  "Write in formal British English with British spelling (colour, organise, metre, programme). Use no slang, " +
  "colloquialisms or street talk.";
// the shipped names of the models in the /model picker (pi-agent/models.json)
export const DEFAULT_NAMES: Record<string, string> = {
  "qwen3.5-4b": "C3P0", "qwen3.5-4b-fast": "WALL-E", "qwen3.5-4b-abl": "COS", "qwen3.5-4b-uabl": "Skynet",
};

// other names a shipped name answers to; they apply while the model keeps that name. The first two are the ones the
// model is told about; the rest are ways whisper writes the name.
export const DEFAULT_ALIASES: Record<string, string[]> = {
  C3P0: ["Seethreepeeoh", "Protocol", "C-3PO", "Threepio"], "WALL-E": ["Wall-E", "Wally", "Walle"],
  COS: ["C.O.S.", "Central Operating System"], Skynet: ["Sky Net"],
};

export type Identity = { name: string; style: string; aliases: string[] };
type Stored = { names: Record<string, string>; style: string };

function readStored(file: string): Stored {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    const names = j && typeof j.names === "object" && j.names ? Object.fromEntries(
      Object.entries(j.names).filter(([, v]) => typeof v === "string" && (v as string).trim()).map(([k, v]) => [k, (v as string).trim()])) : {};
    return { names, style: typeof j?.style === "string" && j.style.trim() ? j.style.trim() : DEFAULT_STYLE };
  } catch {
    return { names: {}, style: DEFAULT_STYLE };
  }
}

/** the name and style for the model MODEL (a Pi model id; no model or an unknown one: no name) */
export function loadIdentity(model?: string, file = IDENTITY_FILE): Identity {
  const s = readStored(file);
  const name = model ? s.names[model] ?? DEFAULT_NAMES[model] ?? "" : "";
  return { name, style: s.style, aliases: name && name === DEFAULT_NAMES[model ?? ""] ? DEFAULT_ALIASES[name] ?? [] : [] };
}

/** rename MODEL; the style is written only when it differs from the default, so a new default reaches it */
export function saveName(model: string, name: string, file = IDENTITY_FILE): void {
  const s = readStored(file);
  s.names[model] = name.trim();
  const out: Record<string, unknown> = { names: s.names };
  if (s.style !== DEFAULT_STYLE) out.style = s.style;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
}

/** a name the user can say: letters, digits, spaces, hyphens and apostrophes, 1 to 30 characters */
export const validName = (name: string) => /^[\p{L}\p{N}][\p{L}\p{N} '’-]{0,29}$/u.test(name.trim());

/** what the model is told about itself */
export function identityText(id: Identity): string {
  const also = id.aliases?.length ? ` (also called ${id.aliases.slice(0, 2).join(" or ")})` : "";
  const who = id.name
    ? `Your name is ${id.name}${also}. Give it when asked who you are, and treat a message addressed to ${id.name} as addressed to you. ` +
      "Answer what was asked without introducing yourself or describing your role.\n"
    : "";
  return who + id.style;
}

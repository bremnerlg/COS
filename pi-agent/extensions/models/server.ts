/**
 * server: Options › Models & server › Model server, each assistant's model server settings, and the speed record.
 *
 *   Model server                        one row per assistant: its name, context, drafting and measured speed
 *   └ Skynet                            the assistant's page; changes are kept until Apply
 *       ├ Context size                  ctx-size, Enter for the next size
 *       ├ MTP drafting / Draft tokens   spec-type draft-mtp,… (only for a profile built with an MTP layer)
 *       ├ Unload when idle              sleep-idle-seconds (never, or after 5 min to 1 h)
 *       ├ Model                         Enter: the chat models on this computer, to make one this assistant's
 *       ├ Measured here                 the median speed of its last replies (speed.json)
 *       ├ Apply changes                 writes PROFILE.local.conf and restarts the server when it serves PROFILE
 *       └ Back to the shipped settings  removes PROFILE.local.conf
 *
 * The changes go in PROFILE.local.conf beside the profile: "key value" replaces the profile's key (or adds it),
 * "!key" removes it; bin/qwen-server and cos-train read it after the profile, and the installer never writes it.
 * Applying restarts the model server when it runs that profile; when the restart fails (the model no longer fits,
 * say), the previous file is put back, the server restarted with it, and the page says why. A new context size also
 * goes to Pi (syncPi: contextWindow, maxTokens and the compaction budget, as the installer's pi_models writes them),
 * which reads them at its next start.
 *
 * The speed record: llama-server ends each streamed reply with its timings. recordSpeed keeps the last SPEED_SAMPLES
 * generation speeds of each profile that wrote at least MIN_TOKENS tokens in ~/.local/state/cos/speed.json, started
 * afresh when the profile's model changes. speedChip shows on the Options bar when the assistant in use is slower
 * than the speed target (Options › Models & server › Speed target); every figure is measured on this computer.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Page, Row } from "../options/menu.ts";
import { get } from "../options/settings.ts";
import { DEFAULT_NAMES, loadIdentity } from "../persona/identity.ts";

/** The page's id in Options (the models.server setting opens it). */
export const SERVER_PAGE = "models.server";
/** The assistants' profiles, in the order shown; each one's Pi model id is modelIdOf(profile). */
export const ASSISTANT_PROFILES = ["core", "fast", "abl", "uabl"] as const;
/** The context sizes offered, in tokens. */
export const CTX_CHOICES = [8192, 16384, 24576, 32768, 49152, 65536];
/** Unload after this many idle seconds (0: never). */
export const IDLE_CHOICES = [0, 300, 900, 1800, 3600];
/** The most tokens the MTP layer may draft. */
export const DRAFT_MAX = 6;
/** The lines that make a profile draft with its MTP layer. */
export const MTP_KEYS = ["spec-type", "spec-draft-n-max", "cache-type-k-draft", "cache-type-v-draft"];
/** The chat template lines made for Qwen3.5: a model of another architecture is served with its own template. */
export const TEMPLATE_KEYS = ["chat-template-file", "chat-template-kwargs"];
/** The architecture the COS chat template is made for. */
export const TEMPLATE_ARCH = "qwen35";
/** How long a restart may take. */
export const RESTART_MS = 240_000;
/** The speeds kept per profile, and the fewest tokens a reply needs to count. */
export const SPEED_SAMPLES = 20;
export const MIN_TOKENS = 32;
/** The fewest replies measured before the bar flags a slow assistant. */
export const MIN_SAMPLES = 3;
export const QWEN_SERVER = join(homedir(), ".local/bin/qwen-server");
const STATE = process.env.XDG_STATE_HOME || join(homedir(), ".local/state");
export const SPEED_FILE = join(STATE, "cos/speed.json");
/** COS's Pi folder: models.json and settings.json, which hold each assistant's context window and compaction budget. */
export const PI_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".local/share/cos/agent");
/** Tokens of the fixed prompt Pi sends before any message (the installer's PI_PROMPT_TOKENS, lib/steps.sh). */
export const PI_PROMPT_TOKENS = 8000;
/** The most tokens Pi asks for in one answer (pi-agent/models.json). */
export const PI_MAX_TOKENS = 8192;
/** The profile qwen-server runs (it writes this file at each start). */
export const RUNNING_FILE = join(STATE, "qwen-server/profile");

export const WORDS = {
  title: "Model server",
  header: "Changes apply when you choose Apply; the server restarts if it runs that assistant.",
  ctx: "Context size", ctxHelp: "How many tokens of conversation the assistant keeps. More needs more graphics memory.",
  mtp: "MTP drafting", mtpHelp: "The model's MTP layer drafts tokens ahead, and the model checks them: faster replies, the same text.",
  draft: "Draft tokens", draftHelp: "How many tokens the MTP layer drafts at a time.",
  idle: "Unload when idle", idleHelp: "Free the graphics memory after this long without a request; the next request loads it again.",
  model: "Model", modelHelp: (name: string) => `Enter: make a chat model on this computer ${name}'s model.`,
  measured: "Measured here", measuredHelp: "The median generation speed of the assistant's last replies on this computer.",
  apply: "Apply changes", applyHelp: "Write the changes and restart the model server if it runs this assistant.",
  reset: "Back to the shipped settings", resetHelp: "Remove every change made here to this assistant.",
  pending: "not applied", none: "no changes", never: "never", on: "on", off: "off",
  minutes: (s: number) => (s >= 3600 ? `after ${s / 3600} h` : `after ${s / 60} min`),
  tokens: (n: number) => `${n.toLocaleString("en")} tokens`,
  speed: (s: number, n: number) => `${s.toFixed(0)} tok/s (${n} ${n === 1 ? "reply" : "replies"})`,
  slow: (target: number) => `below the speed target (${target} tok/s): a smaller context or a smaller model is faster`,
  notYet: "not measured yet",
  nextStart: (name: string) => `Saved: ${name} uses it from the next start of the model server.`,
  applied: (name: string) => `${name}'s model server restarted with the changes.`,
  window: (n: number) => ` Pi uses a ${n.toLocaleString("en")}-token window for it from COS's next start.`,
  reverted: (name: string, why: string) => `${name}'s model server did not start with the changes, so they were undone. ${why}`,
  models: (name: string) => `Make it ${name}'s model`,
  modelsEmpty: "No chat models found on this computer besides COS's own (Hugging Face can download one).",
  chosen: (file: string, name: string) => `${name} will serve ${file}. Training trains the model an assistant serves, and only Qwen3.5 (qwen35) models can be trained.`,
  chip: (name: string, s: number) => `${name}: ${s.toFixed(0)} tok/s`,
};

/** PROFILE.local.conf: keys set (their values) and keys removed. */
export type Local = { set: Record<string, string>; drop: string[] };
/** A chat model found on this computer, as the models extension lists it. */
export type Candidate = { name: string; path: string; ctx: number; arch: string; mtp?: boolean; chat: boolean };
/** What the page needs besides the profiles folder (tests give fakes). */
export type ServerDeps = {
  dir: string;
  exec: (cmd: string, args: string[], opts: { timeout: number }) => Promise<{ code: number; stdout: string; stderr: string }>;
  notify: (text: string, level: "info" | "warning") => void;
  candidates: () => Candidate[];
  speedFile?: string;
  identityFile?: string;
  /** COS's Pi folder (PI_DIR unless a test gives its own). */
  piDir?: string;
};

/** The Pi model id of an assistant's profile (cartridges.ts maps them back). */
export const modelIdOf = (profile: string) => (profile === "core" ? "qwen3.5-4b" : `qwen3.5-4b-${profile}`);

/** The assistant's name: the person's own name for it, or its shipped one. */
export function nameOf(profile: string, identityFile?: string): string {
  const id = modelIdOf(profile);
  return loadIdentity(id, identityFile).name || DEFAULT_NAMES[id] || profile;
}

/** A profile's "key value" lines as a map (the first of a repeated key; comments skipped). {} when it is missing. */
export function readProfile(dir: string, profile: string): Record<string, string> {
  let text = "";
  try { text = readFileSync(join(dir, `${profile}.conf`), "utf8"); } catch { return {}; }
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const [k, ...v] = t.split(/\s+/);
    if (!(k in out)) out[k] = v.join(" ");
  }
  return out;
}

/** The changes in PROFILE.local.conf (none when it is missing). */
export function readLocal(dir: string, profile: string): Local {
  const local: Local = { set: {}, drop: [] };
  let text = "";
  try { text = readFileSync(join(dir, `${profile}.local.conf`), "utf8"); } catch { return local; }
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (t.startsWith("!")) { local.drop.push(t.slice(1)); continue; }
    const [k, ...v] = t.split(/\s+/);
    local.set[k] = v.join(" ");
  }
  return local;
}

/** Write PROFILE.local.conf (through a temporary file), or remove it when there are no changes. */
export function writeLocal(dir: string, profile: string, local: Local): void {
  const file = join(dir, `${profile}.local.conf`);
  const lines = [...Object.entries(local.set).map(([k, v]) => `${k} ${v}`.trimEnd()), ...local.drop.map((k) => `!${k}`)];
  if (!lines.length) { rmSync(file, { force: true }); return; }
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${file}.tmp`, `# ${profile}: changes made in Options › Models & server › Model server (read after ${profile}.conf)\n${lines.join("\n")}\n`);
  renameSync(`${file}.tmp`, file);
}

/** The profile as it is served with these changes: key -> value. */
export function served(base: Record<string, string>, local: Local): Record<string, string> {
  const out = { ...base, ...local.set };
  for (const k of local.drop) if (!(k in local.set)) delete out[k];
  return out;
}

/** Set KEY to VALUE in the changes: nothing is kept when it is the profile's own value. */
function setKey(local: Local, base: Record<string, string>, key: string, value: string): Local {
  const next: Local = { set: { ...local.set }, drop: local.drop.filter((k) => k !== key) };
  if (base[key] === value) delete next.set[key]; else next.set[key] = value;
  return next;
}

/** Remove KEY from what is served: nothing is kept when the profile has no such key. */
function dropKey(local: Local, base: Record<string, string>, key: string): Local {
  const next: Local = { set: { ...local.set }, drop: local.drop.filter((k) => k !== key) };
  delete next.set[key];
  if (key in base) next.drop.push(key);
  return next;
}

/** Two sets of changes are the same. */
const same = (a: Local, b: Local) =>
  JSON.stringify([Object.entries(a.set).sort(), [...a.drop].sort()]) === JSON.stringify([Object.entries(b.set).sort(), [...b.drop].sort()]);

/** The next of CHOICES after (or before, step -1) the value nearest to CURRENT. */
function nextOf(choices: number[], current: number, step: 1 | -1): number {
  let at = 0;
  choices.forEach((c, i) => { if (Math.abs(c - current) < Math.abs(choices[at] - current)) at = i; });
  return choices[(at + step + choices.length) % choices.length];
}

/** The speed record: profile -> { model, speeds }. {} when there is none. */
export function readSpeeds(file = SPEED_FILE): Record<string, { model: string; speeds: number[] }> {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    return j && typeof j === "object" && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

/** The median of the speeds measured for a profile, and how many: null before any. */
export function measured(profile: string, file = SPEED_FILE): { speed: number; n: number } | null {
  const s = [...(readSpeeds(file)[profile]?.speeds ?? [])].filter((x) => typeof x === "number" && x > 0).sort((a, b) => a - b);
  if (!s.length) return null;
  const mid = Math.floor(s.length / 2);
  return { speed: s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2, n: s.length };
}

/** The profile qwen-server runs now ("" when unknown). */
export function runningProfile(file = RUNNING_FILE): string {
  try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
}

/**
 * Record a reply's generation speed from llama-server's timings (a streamed chunk with none is ignored).
 * @param data the parsed stream chunk
 * @param profile the profile that answered
 * @param model the model file it serves (a new model starts the record afresh)
 * @returns whether a speed was recorded
 */
export function recordSpeed(data: unknown, profile: string, model: string, file = SPEED_FILE): boolean {
  const t = (data as { timings?: { predicted_n?: number; predicted_per_second?: number } } | null)?.timings;
  if (!profile || !t || !(t.predicted_per_second! > 0) || (t.predicted_n ?? 0) < MIN_TOKENS) return false;
  const all = readSpeeds(file);
  const had = all[profile]?.model === model ? all[profile].speeds : [];
  all[profile] = { model, speeds: [...had, Math.round(t.predicted_per_second! * 10) / 10].slice(-SPEED_SAMPLES) };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 1) + "\n");
  renameSync(`${file}.tmp`, file);
  return true;
}

/** The bar's chip: the running assistant when it is measured below the speed target, else "". */
export function speedChip(profile = runningProfile(), file = SPEED_FILE, identityFile?: string): string {
  const m = (ASSISTANT_PROFILES as readonly string[]).includes(profile) ? measured(profile, file) : null;
  const target = Number(get("models.speedTarget") ?? 20);
  return m && m.n >= MIN_SAMPLES && m.speed < target ? WORDS.chip(nameOf(profile, identityFile), m.speed) : "";
}

/**
 * Pi's compaction budget for a context window, as the installer's pi_models computes it (lib/steps.sh budget): a
 * reserve for the answer, and what a compaction keeps.
 */
export function budget(ctx: number): { reserveTokens: number; keepRecentTokens: number } {
  const reserve = Math.max(2048, Math.min(10240, Math.floor(ctx / 3)));
  const keep = Math.max(1024, Math.floor(Math.floor(0.45 * (ctx - reserve - PI_PROMPT_TOKENS)) / 1024) * 1024);
  return { reserveTokens: reserve, keepRecentTokens: keep };
}

/** Rewrite a JSON file through a temporary file. */
function writeJson(file: string, doc: unknown): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(doc, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

/**
 * Give Pi the assistant's new context window: its contextWindow and maxTokens in models.json and its compaction
 * budget in settings.json, as pi_models writes them at install. A file that is missing or unreadable is left alone.
 * @returns whether models.json lists the assistant
 */
export function syncPi(profile: string, ctx: number, dir = PI_DIR): boolean {
  if (!(ctx > 0)) return false;
  const id = modelIdOf(profile);
  let listed = false;
  try {
    const file = join(dir, "models.json");
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const m = doc?.providers?.local?.models?.find((x: { id?: string }) => x.id === id);
    if (m) { m.contextWindow = ctx; m.maxTokens = Math.min(PI_MAX_TOKENS, Math.floor(ctx / 2)); writeJson(file, doc); listed = true; }
  } catch { /* no models.json: nothing to change */ }
  try {
    const file = join(dir, "settings.json");
    const st = JSON.parse(readFileSync(file, "utf8"));
    const over = ((st.compaction ??= {}).modelOverrides ??= {});
    over[`local/${id}`] = budget(ctx);
    writeJson(file, st);
  } catch { /* no settings.json: nothing to change */ }
  return listed;
}

/**
 * Write the changes and restart the server when it runs the profile; a failed restart puts the old changes back.
 * Changes that stand give Pi the served context window (syncPi).
 * @returns whether the changes stand
 */
export async function apply(deps: ServerDeps, profile: string, next: Local): Promise<boolean> {
  const name = nameOf(profile, deps.identityFile);
  const prev = readLocal(deps.dir, profile);
  writeLocal(deps.dir, profile, next);
  const ctx = Number(served(readProfile(deps.dir, profile), next)["ctx-size"] || 0);
  const window = ctx !== Number(served(readProfile(deps.dir, profile), prev)["ctx-size"] || 0)
    && syncPi(profile, ctx, deps.piDir) ? WORDS.window(ctx) : "";
  const status = await deps.exec(QWEN_SERVER, ["status"], { timeout: 10_000 });
  if (!status.stdout.startsWith(`running: ${profile} `)) { deps.notify(WORDS.nextStart(name) + window, "info"); return true; }
  const r = await deps.exec(QWEN_SERVER, ["restart"], { timeout: RESTART_MS });
  if (r.code === 0) { deps.notify(WORDS.applied(name) + window, "info"); return true; }
  writeLocal(deps.dir, profile, prev);
  if (window) syncPi(profile, Number(served(readProfile(deps.dir, profile), prev)["ctx-size"] || 0), deps.piDir);
  await deps.exec(QWEN_SERVER, ["restart"], { timeout: RESTART_MS });
  const why = `${r.stdout}\n${r.stderr}`.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 4).join(" ");
  deps.notify(WORDS.reverted(name, why), "warning");
  return false;
}

/**
 * The changes for serving a found model: its file, a context it supports, and no drafting or Qwen3.5 template it
 * cannot use.
 */
export function modelChanges(local: Local, base: Record<string, string>, m: Candidate): Local {
  let next = setKey(local, base, "model", m.path);
  const ctx = Number(served(base, next)["ctx-size"] || 0);
  if (m.ctx && ctx > m.ctx) next = setKey(next, base, "ctx-size", String(m.ctx));
  if (!m.mtp) for (const k of MTP_KEYS) next = dropKey(next, base, k);
  if (m.arch !== TEMPLATE_ARCH) for (const k of TEMPLATE_KEYS) next = dropKey(next, base, k);
  return next;
}

/**
 * One assistant's page: its settings, kept in the page until Apply.
 * @param deps the profiles folder, commands and notices
 * @param profile the assistant's profile
 * @returns the page
 */
export function assistantPage(deps: ServerDeps, profile: string): Page {
  const name = nameOf(profile, deps.identityFile);
  const base = readProfile(deps.dir, profile);
  let saved = readLocal(deps.dir, profile);
  let pending = saved;
  const now = () => served(base, pending);
  const mtpBuilt = /draft-mtp/.test(base["spec-type"] ?? "");
  const rows = (): Row[] => {
    const s = now();
    const ctx = Number(s["ctx-size"] || 0);
    const idle = Number(s["sleep-idle-seconds"] || 0);
    const drafting = /draft-mtp/.test(s["spec-type"] ?? "");
    const speed = measured(profile, deps.speedFile);
    const target = Number(get("models.speedTarget") ?? 20);
    const out: Row[] = [
      { id: "ctx", label: WORDS.ctx, value: WORDS.tokens(ctx), help: WORDS.ctxHelp, changed: s["ctx-size"] !== base["ctx-size"],
        cycle: (step) => { pending = setKey(pending, base, "ctx-size", String(nextOf(CTX_CHOICES, ctx, step))); } },
    ];
    if (mtpBuilt) {
      out.push({ id: "mtp", label: WORDS.mtp, value: drafting ? WORDS.on : WORDS.off, help: WORDS.mtpHelp, changed: drafting !== mtpBuilt,
        cycle: () => {
          pending = MTP_KEYS.reduce((l, k) => (drafting ? dropKey(l, base, k) : k in base ? setKey(l, base, k, base[k]) : l), pending);
        } });
      if (drafting) {
        const n = Number(s["spec-draft-n-max"] || 3);
        out.push({ id: "draft", label: WORDS.draft, value: String(n), help: WORDS.draftHelp, changed: s["spec-draft-n-max"] !== base["spec-draft-n-max"],
          cycle: (step) => { pending = setKey(pending, base, "spec-draft-n-max", String(((n - 1 + step + DRAFT_MAX) % DRAFT_MAX) + 1)); } });
      }
    }
    out.push(
      { id: "idle", label: WORDS.idle, value: idle ? WORDS.minutes(idle) : WORDS.never, help: WORDS.idleHelp,
        changed: (s["sleep-idle-seconds"] ?? "") !== (base["sleep-idle-seconds"] ?? ""),
        cycle: (step) => {
          const v = nextOf(IDLE_CHOICES, idle, step);
          pending = v ? setKey(pending, base, "sleep-idle-seconds", String(v)) : dropKey(pending, base, "sleep-idle-seconds");
        } },
      { id: "model", label: WORDS.model, value: basename(s.model ?? ""), help: WORDS.modelHelp(name), changed: s.model !== base.model,
        open: () => modelsChoice(deps, name, base, () => pending, (l) => { pending = l; }) },
      { id: "measured", label: WORDS.measured, value: speed ? WORDS.speed(speed.speed, speed.n) : WORDS.notYet,
        help: speed && speed.speed < target ? WORDS.slow(target) : WORDS.measuredHelp },
      { id: "apply", label: WORDS.apply, value: same(pending, saved) ? WORDS.none : WORDS.pending, help: WORDS.applyHelp,
        run: async () => { if (!same(pending, saved) && await apply(deps, profile, pending)) saved = pending; else pending = saved = readLocal(deps.dir, profile); } },
      { id: "reset", label: WORDS.reset, help: WORDS.resetHelp, changed: !same(saved, { set: {}, drop: [] }),
        run: async () => { const none = { set: {}, drop: [] }; if (await apply(deps, profile, none)) saved = pending = none; } },
    );
    return out;
  };
  return { id: `${SERVER_PAGE}.${profile}`, title: name, header: () => [WORDS.header], rows };
}

/** The chat models on this computer, to make one the assistant's model (kept until Apply). */
function modelsChoice(deps: ServerDeps, name: string, base: Record<string, string>, pending: () => Local, choose: (l: Local) => void): Page {
  return {
    id: `${SERVER_PAGE}.model`,
    title: WORDS.models(name),
    empty: WORDS.modelsEmpty,
    rows: () => deps.candidates().filter((m) => m.chat).map((m): Row => ({
      id: `model:${m.path}`, label: m.name, value: [m.arch, `${m.ctx} tokens`, m.mtp ? "MTP" : ""].filter(Boolean).join(" · "),
      changed: served(base, pending()).model === m.path, keywords: m.path,
      run: () => { choose(modelChanges(pending(), base, m)); deps.notify(WORDS.chosen(basename(m.path), name), "info"); },
    })),
  };
}

/** The Model server page: one row per installed assistant, opening its page. */
export function serverPage(deps: ServerDeps): Page {
  return {
    id: SERVER_PAGE,
    title: WORDS.title,
    rows: () => ASSISTANT_PROFILES.filter((p) => existsSync(join(deps.dir, `${p}.conf`))).map((p): Row => {
      const s = served(readProfile(deps.dir, p), readLocal(deps.dir, p));
      const speed = measured(p, deps.speedFile);
      const value = [WORDS.tokens(Number(s["ctx-size"] || 0)), /draft-mtp/.test(s["spec-type"] ?? "") ? "MTP" : "",
        speed ? `${speed.speed.toFixed(0)} tok/s` : ""].filter(Boolean).join(" · ");
      return { id: `assistant:${p}`, label: nameOf(p, deps.identityFile), value, changed: existsSync(join(deps.dir, `${p}.local.conf`)),
        open: () => assistantPage(deps, p) };
    }),
  };
}

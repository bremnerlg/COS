/**
 * pref logic: the /pref command and the rules in every answer, and wire(), which registers them with Pi. It is tested
 * with a fake Pi, a temporary folder, a fake exec and fake dialogs.
 *
 * A rule is a sentence COS follows in every answer ("Give the unit with every number"). Rules come only from /pref:
 * training (/train) never makes, tests or changes one; /train synthesize can only read one, to write examples of it.
 * cos-train keeps them (rules.jsonl in the training folder, cartridges/train/ct/rules.py); /pref runs it with --json
 * --in-cos, so the next step it suggests is named as a /pref command.
 *
 * /pref add TEXT proposes a rule and asks whether to use it at once, untested; /pref test RULE asks COS the rule's test
 * prompts with it, then small talk and the quick evaluation set, and offers to turn it on when it passes; /pref on RULE
 * turns one on (an untested or failed one only after a confirm); /pref off RULE retires it; /pref list shows them all.
 * RULE is its id, rule-3 or just 3.
 *
 * Active rules go into the system prompt of every run, re-read whenever rules.jsonl changes, so a rule turned on in
 * one conversation reaches every open one at its next prompt. They are also repeated beside every question the model
 * reads (as the persona's reminder is): the 4B model follows a rule about format from the system prompt alone, but a
 * rule about content (units, what to leave out) mostly only when it is next to the question. The same text is added
 * to every user message on every request, so the cached prompt prefix stays valid until the rules change.
 * COS_TRAIN_DUMP_PROMPT=FILE writes the system prompt, rules included, to FILE (cos-train's over-refusal benchmark uses
 * COS's own).
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { remind } from "../persona/index.ts";
import type { Page, Row } from "../options/menu.ts";
import { PAGE_EVENT } from "../options/panel.ts";

export const TRAIN_HOME = process.env.COS_TRAIN_HOME || join(homedir(), ".local/share/cos/training");
export const RULES_FILE = join(TRAIN_HOME, "rules.jsonl");
export const COS_TRAIN = join(homedir(), ".local/bin/cos-train");
export const NOTE_TYPE = "training-rules";                           // the custom message type older sessions hold the rules in
const RULES_TAG = "training_rules";                                  // the system prompt section that holds the active rules
export const RULES_REMINDER = "Training rules:";                     // starts the rules' line beside each question
const QUICK_MS = 30_000;                                             // a cos-train command that answers at once
const NOTE_MS = 15_000;                                              // cos-train rules note
export const TEST_MS = 3_600_000;                                    // a rule's test: its prompts, small talk and the quick eval
const UNTESTED = "has not passed a test yet";                        // cos-train's refusal to turn on an untested rule

/** Runs a program with arguments for at most timeout ms; out is stdout, err stderr. */
export type Exec = (cmd: string, args: string[], timeout: number) => Promise<{ code: number; out: string; err?: string }>;

/** The /pref subcommands: [name, usage, what it does]. */
export const SUBCOMMANDS: Array<[string, string, string]> = [
  ["add", "add TEXT", "a rule for every answer, e.g. /pref add Give the unit with every number"],
  ["list", "list", "every rule, whether it is on and how its test went"],
  ["test", "test RULE", "ask COS its test questions with the rule, then offer to turn it on"],
  ["on", "on RULE", "use the rule in every answer"],
  ["off", "off RULE", "stop using it"],
];
const USAGE_WIDTH = 12;                                              // the usage column of /pref's list

/** What /pref alone shows: every subcommand with what it does. */
export function usage(): string {
  return ["/pref SUBCOMMAND: the rules COS follows in every answer (RULE is its id: rule-3, or 3)",
    ...SUBCOMMANDS.map(([, u, what]) => `  ${u.padEnd(USAGE_WIDTH)}${what}`)].join("\n");
}

/** The subcommands that start with what is typed, for Pi's completion menu (null once the subcommand is typed). */
export function completions(prefix: string): Array<{ value: string; label: string; description: string }> | null {
  const typed = prefix.trimStart();
  if (/\s/.test(typed)) return null;
  return SUBCOMMANDS.filter(([name]) => name.startsWith(typed.toLowerCase()))
    .map(([name, u, what]) => ({ value: name, label: name, description: `${u}: ${what}` }));
}

/** The rule id an argument names: "rule-3" or "3"; "" when it names none. */
export function ruleIdOf(arg: string): string {
  const m = /^(?:rule-)?(\d+)$/i.exec(arg.trim());
  return m ? `rule-${m[1]}` : "";
}

/** The system prompt with the active rules added as their own section ("" rules leave it as it is). */
export function withRules(prompt: string, rules: string): string {
  return rules ? `${prompt}\n\n<${RULES_TAG}>\n${rules.trim()}\n</${RULES_TAG}>` : prompt;
}

/** The active rules as one line for beside each question ("" when there are none): the rule lines of the rules text,
 *  each ending in a full stop. */
export function rulesReminder(rules: string): string {
  const items = rules.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()).filter(Boolean)
    .map((t) => (/[.!?]$/.test(t) ? t : `${t}.`));
  return items.length ? `${RULES_REMINDER} ${items.join(" ")}` : "";
}

/** When a file last changed (ms), or 0 when it does not exist. */
function changedAt(file: string): number {
  try { return statSync(file).mtimeMs; } catch { return 0; }
}

/** The active rules for the system prompt (plus a rule under test: COS_TRAIN_TRY), from cos-train; "" when none. */
export async function rulesNote(exec: Exec, tryId = process.env.COS_TRAIN_TRY ?? "", bin = COS_TRAIN): Promise<string> {
  if (!existsSync(bin)) return "";
  const r = await exec(bin, ["rules", "note", ...(tryId ? ["--try", tryId] : [])], NOTE_MS);
  return r.code === 0 ? r.out.trim() : "";
}

/** Register /pref and the rules in every run with Pi. */
/** The Rules page's id and words. */
export const RULES_PAGE = "training.rules";
export const RULES_WORDS = {
  title: "Rules", add: "Add a rule…", addHelp: "A rule COS follows in every answer (/pref add TEXT)", addPrompt: "The rule, in a sentence",
  loading: "Reading the rules …", none: "No rules yet: add one above.", on: "on", off: "off", untested: "untested",
  help: (on: boolean, n: string) => `Enter: turn it ${on ? "off" : "on"} · /pref test ${n} tests it`,
};

/** A rule as cos-train rules list gives it. */
export type RuleEntry = { id: string; status: string; text: string; tested?: { passed: boolean } | null };

/**
 * The Rules page: "Add a rule…", then every rule with whether it is on and tested; Enter turns one on or off (an
 * untested one asks first, as /pref on does).
 * @param list the rules (cos-train rules list)
 * @param toggle turn a rule on (true) or off
 * @param add ask for a rule's text and add it
 */
export function rulesPage(list: () => Promise<RuleEntry[]>, toggle: (id: string, on: boolean) => Promise<void>, add: () => Promise<void>): Page {
  const addRow: Row = { id: "rule:add", label: RULES_WORDS.add, help: RULES_WORDS.addHelp, run: add };
  return {
    id: RULES_PAGE,
    title: RULES_WORDS.title,
    empty: RULES_WORDS.loading,
    rows: () => [addRow],
    remoteMin: 0,
    remote: async (query) => {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const rules = (await list()).filter((r) => words.every((w) => `${r.id} ${r.text}`.toLowerCase().includes(w)));
      const rows = rules.map((r): Row => {
        const on = r.status === "active";
        const tested = r.tested ? (r.tested.passed ? "tested" : "failed its test") : RULES_WORDS.untested;
        return { id: `rule:${r.id}`, label: r.text, keywords: r.id, value: `${on ? RULES_WORDS.on : RULES_WORDS.off} · ${tested}`,
          help: RULES_WORDS.help(on, r.id.replace(/^rule-/, "")), run: () => toggle(r.id, !on) };
      });
      return [addRow, ...(rows.length ? rows : [{ id: "rule:none", label: RULES_WORDS.none }])];
    },
  };
}

export function wire(pi: any): void {
  let note = "";                                                    // the active rules, as the system prompt holds them
  let rulesChangedAt = -1;                                          // rules.jsonl's change time when note was read
  const exec: Exec = async (cmd, args, timeout) => {
    try {
      const r = await pi.exec(cmd, args, { timeout });
      return { code: r.code ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
    } catch (e) {
      return { code: 127, out: "", err: `${cmd} failed to run: ${e instanceof Error ? e.message : String(e)}` };
    }
  };
  /** Run cos-train with --json --in-cos: its parsed output, or { error } with why it failed. */
  const cosTrain = async (args: string[], timeout: number): Promise<any> => {
    if (!existsSync(COS_TRAIN)) return { error: "cos-train is not installed: run install.sh" };
    const r = await exec(COS_TRAIN, ["--json", "--in-cos", ...args], timeout);
    let doc: any = null;
    try { doc = JSON.parse(r.out); } catch { /* reported below */ }
    if (r.code === 0 && doc && typeof doc === "object") return doc;
    return { error: doc?.error || [r.out, r.err].filter(Boolean).join("\n").trim().slice(0, 300) || `cos-train exited ${r.code}` };
  };
  /** Run cos-train for the text a person reads (no --json): its output and whether it succeeded. */
  const cosTrainText = async (args: string[], timeout: number): Promise<{ ok: boolean; text: string }> => {
    if (!existsSync(COS_TRAIN)) return { ok: false, text: "cos-train is not installed: run install.sh" };
    const r = await exec(COS_TRAIN, ["--in-cos", ...args], timeout);
    const text = (r.code === 0 ? r.out : [r.out, r.err].filter(Boolean).join("\n")).trim();
    return { ok: r.code === 0, text: text || `cos-train exited ${r.code}` };
  };
  // the rules are read again whenever rules.jsonl changed: by /pref here or in another conversation (the panel's warm
  // one stays open for hours)
  const refreshNote = async (force = false) => {
    const at = changedAt(RULES_FILE);
    if (!force && at === rulesChangedAt) return;
    rulesChangedAt = at;
    note = await rulesNote(exec);
  };
  const status = (ctx: any, text: string | undefined) => { try { ctx.ui.setStatus?.("pref", text); } catch { /* stale */ } };

  pi.on("session_start", async () => {
    await refreshNote(true);
    pi.events?.emit?.(PAGE_EVENT, { id: RULES_PAGE, page: (ctx: any) => rulesPage(
      async () => { const r = await cosTrain(["rules", "list"], QUICK_MS); if (r.error) throw new Error(r.error); return Array.isArray(r) ? r : []; },
      (id, on) => (on ? turnOn(id, ctx) : turnOff(id, ctx)),
      async () => { const text = await ctx.ui.input(RULES_WORDS.addPrompt, ""); if (text?.trim()) await add(text.trim(), ctx); }) });
  });
  pi.on("before_agent_start", async (event: any) => {
    await refreshNote();
    const systemPrompt = withRules(event.systemPrompt, note);
    if (process.env.COS_TRAIN_DUMP_PROMPT) {
      try { writeFileSync(process.env.COS_TRAIN_DUMP_PROMPT, systemPrompt); } catch { /* best-effort */ }
    }
    return note ? { systemPrompt } : undefined;
  });
  // the rules again beside each question, as the model reads it (nothing is stored)
  pi.on("context", async (event: any) => {
    const reminder = rulesReminder(note);
    return reminder ? { messages: remind(event.messages, reminder) } : undefined;
  });

  /** Turn rule rid on, asking first when it has not passed a test (cos-train refuses it without --force). */
  const turnOn = async (rid: string, ctx: any) => {
    let r = await cosTrain(["rules", "activate", rid], QUICK_MS);
    if (r.error && String(r.error).includes(UNTESTED)) {
      if (!ctx.hasUI || !(await ctx.ui.confirm("COS rule", `${rid} has not passed a test (/pref test ${rid.replace(/^rule-/, "")}). Use it untested?`))) {
        ctx.ui.notify(`${rid} stays off.`, "info"); return;
      }
      r = await cosTrain(["rules", "activate", rid, "--force"], QUICK_MS);
    }
    if (r.error) { ctx.ui.notify(`${rid} was not turned on: ${r.error}`, "warning"); return; }
    await refreshNote(true);
    ctx.ui.notify(`${rid} is on from your next question: ${r.text}`, "info");
  };

  /** /pref off RULE: retire the rule, from the next question. */
  const turnOff = async (rid: string, ctx: any) => {
    const r = await cosTrain(["rules", "retire", rid], QUICK_MS);
    if (r.error) { ctx.ui.notify(`${rid} was not turned off: ${r.error}`, "warning"); return; }
    await refreshNote(true);
    ctx.ui.notify(`${rid} is off from your next question.`, "info");
  };

  /** /pref add TEXT: propose a rule, and use it at once untested if the person says so (else /pref test tests it). */
  const add = async (text: string, ctx: any) => {
    if (!text) { ctx.ui.notify("usage: /pref add TEXT", "warning"); return; }
    const r = await cosTrain(["rules", "propose", "--source", "pref", "--", text], QUICK_MS);
    if (r.error || !r.id) { ctx.ui.notify(`The rule was not saved: ${r.error ?? "no rule id"}`, "warning"); return; }
    const n = String(r.id).replace(/^rule-/, "");
    const now = ctx.hasUI && await ctx.ui.confirm("COS rule", `Use "${text}" from now on, untested? (No: /pref test ${n} tests it first.)`);
    if (!now) { ctx.ui.notify(`${r.id} saved, off: /pref test ${n} tests it, /pref on ${n} uses it.`, "info"); return; }
    const on = await cosTrain(["rules", "activate", r.id, "--force"], QUICK_MS);
    if (on.error) { ctx.ui.notify(`The rule was not turned on: ${on.error}`, "warning"); return; }
    await refreshNote(true);
    ctx.ui.notify(`${r.id} is on from your next question.`, "info");
  };

  /** /pref test RULE: the rule's test, shown whole; a rule that passes is offered to be turned on. */
  const test = async (rid: string, ctx: any) => {
    status(ctx, `pref: testing ${rid}`);
    const r = await cosTrainText(["rules", "test", rid], TEST_MS);
    status(ctx, undefined);
    ctx.ui.notify(r.text, r.ok ? "info" : "warning");
    if (r.ok && ctx.hasUI && await ctx.ui.confirm("COS rule", `${rid} passed. Use it from now on?`)) await turnOn(rid, ctx);
  };

  pi.registerCommand("pref", {
    description: "The rules COS follows in every answer: /pref add TEXT, list, test, on, off (/pref alone lists them)",
    getArgumentCompletions: (prefix: string) => completions(prefix),
    handler: async (args: string, ctx: any) => {
      const line = args.trim();
      const sub = (line.split(/\s+/)[0] ?? "").toLowerCase();
      const rest = line.slice(sub.length).trim();
      if (!sub) { ctx.ui.notify(usage(), "info"); return; }
      if (sub === "add") { await add(rest, ctx); return; }
      if (sub === "list") {
        const r = await cosTrainText(["rules", "list"], QUICK_MS);
        ctx.ui.notify(r.text, r.ok ? "info" : "warning"); return;
      }
      if (!SUBCOMMANDS.some(([name]) => name === sub)) { ctx.ui.notify(`There is no /pref ${sub}.\n${usage()}`, "warning"); return; }
      const rid = ruleIdOf(rest);
      if (!rid) { ctx.ui.notify(`usage: /pref ${sub} RULE (its id from /pref list: rule-3, or 3)`, "warning"); return; }
      if (sub === "test") { await test(rid, ctx); return; }
      if (sub === "on") { await turnOn(rid, ctx); return; }
      await turnOff(rid, ctx);
    },
  });
}

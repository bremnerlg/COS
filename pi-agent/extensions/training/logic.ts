/**
 * training logic: the feedback commands, the rules in the system prompt and the train mode's tools, and wire(), which
 * registers them with Pi. index.ts only adds the tools' typebox schemas, so all of this is tested with a fake Pi, a
 * temporary folder, a fake exec and a fake confirmation dialog.
 *
 * Feedback records go to feedback.jsonl in the training folder (~/.local/share/cos/training, or COS_TRAIN_HOME). Only
 * the person's words and COS's final replies are kept, with the turn before the question (so a follow-up keeps what
 * it refers to): attachments from the panel and tool output never are (a tool result can hold text from the person's
 * folders or books). Everything else (rules, datasets, jobs, deployment) is cos-train's, which the tools run with
 * --json.
 *
 * /train retrains the weights: cos-train train compiles the feedback saved so far (each /bad reason is fixed by the
 * model first), trains a LoRA adapter, evaluates it and deploys it only when it passed, all in the background, with the
 * model server switched and stopped meanwhile. /train asks first, then watches retrain.json and reports the outcome.
 * /pref adds a rule to the prompt instead: rules are never trained into the weights.
 *
 * Every training step can be run inside COS in two ways: the train mode's model calls a tool, or the person types
 * /training STEP, which runs the same tool spec directly, with no model involved. Steps that take minutes run in the
 * background (one at a time, shown in the status line) and report when they finish, so the conversation stays usable.
 * cos-train is run with --in-cos, so the next step it suggests is named as a /training command.
 *
 * /bad WHY offers to answer again with the reason given. A /good on that answer is recorded with "revises" (the /bad
 * record's id), which cos-train turns into a preference pair: the answer given again over the one the /bad was about.
 * Active rules go into the system prompt of every run, re-read whenever rules.jsonl changes, so a rule activated in
 * one conversation reaches every open one at its next prompt. They are also repeated beside every question the model
 * reads (as the persona's reminder is): the 4B model follows a rule about format from the system prompt alone, but a
 * rule about content (units, what to leave out) mostly only when it is next to the question. The same text is added
 * to every user message on every request, so the cached prompt prefix stays valid until the rules change.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { remind } from "../persona/index.ts";

export const TRAIN_HOME = process.env.COS_TRAIN_HOME || join(homedir(), ".local/share/cos/training");
export const FEEDBACK_FILE = join(TRAIN_HOME, "feedback.jsonl");
export const RULES_FILE = join(TRAIN_HOME, "rules.jsonl");
export const RETRAIN_FILE = join(TRAIN_HOME, "retrain.json");       // the newest /train: its stage and outcome (ct/retrain.py)
export const RETRAIN_ENDED = ["done", "failed"];                     // the stages a /train ends in
const RETRAIN_WATCH_MS = 30_000;                                     // how often a running /train's stage is read
export const COS_TRAIN = join(homedir(), ".local/bin/cos-train");
export const NOTE_TYPE = "training-rules";                           // the custom message type older sessions hold the rules in
const MODE_EVENT = "cos:mode";                                      // the cartridges extension's mode for each prompt
export const SHOWN = 10;                                             // records /feedback lists
const MAX_TEXT = 8000;                                               // characters kept of a prompt or reply
const MAX_NOTE = 1000;                                               // characters kept of a /good or /bad note
const RULES_TAG = "training_rules";                                  // the system prompt section that holds the active rules
export const RULES_REMINDER = "Training rules:";                     // starts the rules' line beside each question

/** One turn of the conversation before a rated question, as a record keeps it. */
export type Turn = { role: "user" | "assistant"; content: string };
/** The last exchange: what the person asked and what COS answered, with the context a record keeps. revises is the
 *  id of the /bad record this exchange answers again ("" for an ordinary question). */
export type Exchange = {
  prompt: string; reply: string; tools: string[]; searched: boolean; mode: string; packs: string[]; complete: boolean;
  context: Turn[]; revises: string;
};
/** One feedback record (see cartridges/train/ct/feedback.py). */
export type FeedbackRecord = {
  v: 1; id: string; time: string; rating: "good" | "bad" | "better"; note: string; correction: string; prompt: string;
  reply: string; model: string; profile: string; mode: string; packs: string[]; session: string; tools: string[];
  searched: boolean; context?: Turn[]; revises?: string;
};
/** Runs a program with arguments for at most timeout ms, cancelled by signal when given; out is stdout, err stderr. */
export type Exec = (cmd: string, args: string[], timeout: number, signal?: AbortSignal) =>
  Promise<{ code: number; out: string; err?: string }>;

export const SEARCH_TOOLS = new Set(["lookup", "lookup_open", "kb_search", "kb_page", "web_search", "web_fetch"]);

/** True when a tool result is a failed lookup card or marked error, never a successful search. */
function searchFailed(event: { isError?: boolean; content?: unknown; details?: { tier?: string } }): boolean {
  const text = Array.isArray(event.content)
    ? (event.content as Array<{ type?: string; text?: string }>).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n")
    : typeof event.content === "string" ? event.content : "";
  return !!event.isError || /^lookup failed/.test(text) || event.details?.tier === "ERROR";
}
const PROFILES: Record<string, string> = {
  "qwen3.5-4b": "core", "qwen3.5-4b-fast": "fast", "qwen3.5-4b-abl": "abl", "qwen3.5-4b-uabl": "uabl",
};

/** A fresh, empty exchange. */
export const freshExchange = (prompt = ""): Exchange =>
  ({ prompt, reply: "", tools: [], searched: false, mode: "", packs: [], complete: false, context: [], revises: "" });

/** The turn a new question follows: the last finished exchange's question (attachments stripped) and answer, or []
 *  when there is none. */
export function contextOf(last: Exchange): Turn[] {
  if (!last.complete || !last.prompt || !last.reply) return [];
  return [{ role: "user", content: stripAttachments(last.prompt).slice(0, MAX_TEXT) }, { role: "assistant", content: last.reply.slice(0, MAX_TEXT) }];
}

/** The message that asks COS to answer the last question again, fixing what the person said was wrong with it. */
export function retryPrompt(note: string): string {
  return `My last question was not answered well: ${note.trim()}\nAnswer that question again, fixing this.`;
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

/** The prompt without the panel's attachments (selected text, text read off the screen): they are the person's data,
 *  not their words, and are never stored. */
export function stripAttachments(prompt: string): string {
  return prompt.replace(/<(\w+) note="data the user selected[^"]*">[\s\S]*?<\/\1>/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** The assistant slot (core, fast, abl, uabl) a model id belongs to; a tuned one (…-tuned-NAME) counts as its slot. */
export function profileOf(modelId: string): string {
  return PROFILES[modelId.replace(/-tuned-[a-z0-9-]+$/, "")] ?? "";
}

/** Every feedback record in a file, oldest first. */
export function readFeedback(file = FEEDBACK_FILE): FeedbackRecord[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((l) => {
    try { const r = JSON.parse(l); return r && typeof r === "object" ? [r as FeedbackRecord] : []; } catch { return []; }
  });
}

/** An opaque session id safe to keep and share: a session file path becomes a short hash (matching dataset.py). */
export function sessionKey(session: string): string {
  const s = String(session || "");
  if (!s || s.startsWith("self-")) return s;
  if (/[\\/]/.test(s) || s.startsWith("~"))
    return "s-" + createHash("sha256").update(s).digest("hex").slice(0, 16);
  return s;
}

/** The feedback ids that rules.jsonl names as a rule's source (cos-train rules from-feedback joins several with
 *  commas): they stay taken after their records are forgotten. */
export function ruleSourceIds(file = RULES_FILE): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((line) => {
    try {
      const e = JSON.parse(line);
      return e?.event === "proposed" ? String(e.source ?? "").split(",").filter((x) => /^fb-\d+$/.test(x)) : [];
    } catch { return []; }
  });
}

/** The record for the last exchange, or why there is none to rate. Its id is one past every id still recorded,
 *  named by a record's revises, or in taken (a rule's sources), so a forgotten record's id is never given again. */
export function makeRecord(
  rating: FeedbackRecord["rating"], text: string, ex: Exchange,
  meta: { model: string; session: string; now: Date; existing: FeedbackRecord[]; taken?: string[] },
): FeedbackRecord | string {
  if (!ex.complete || !ex.prompt || !ex.reply) return "There is no finished answer to rate yet: ask something first.";
  if (rating === "better" && !text.trim()) return "usage: /better THE REPLY YOU WANTED";
  const ids = [...meta.existing.flatMap((r) => [r.id, r.revises ?? ""]), ...(meta.taken ?? []), ex.revises];
  const n = Math.max(0, ...ids.map((id) => Number(String(id).replace(/^fb-/, "")) || 0)) + 1;
  return {
    v: 1, id: `fb-${n}`, time: meta.now.toISOString(), rating,
    note: rating === "better" ? "" : text.trim().slice(0, MAX_NOTE), correction: rating === "better" ? text.trim().slice(0, MAX_TEXT) : "",
    prompt: stripAttachments(ex.prompt).slice(0, MAX_TEXT), reply: ex.reply.slice(0, MAX_TEXT),
    model: meta.model, profile: profileOf(meta.model), mode: ex.mode, packs: ex.packs, session: sessionKey(meta.session),
    tools: [...new Set(ex.tools)], searched: ex.searched,
    ...(ex.context.length ? { context: ex.context } : {}),
    ...(rating === "good" && ex.revises ? { revises: ex.revises } : {}),       // the answer given again after that /bad
  };
}

/** What /train's words ask for: nothing (or an assistant's slot) starts it, "status" shows the newest one; anything
 *  else gives the usage to show. */
export function trainArgs(args: string): { action: "start"; slot: string } | { action: "status" } | string {
  const w = args.trim().toLowerCase();
  if (!w) return { action: "start", slot: "" };
  if (w === "status") return { action: "status" };
  if (SLOTS.includes(w)) return { action: "start", slot: w };
  return "usage: /train [core|fast|abl|uabl] retrains the weights from your feedback; /train status shows how it went. "
    + "/pref RULE sets a rule instead.";
}

/** The parts of cos-train train --plan's answer /train uses (ct/cli.py train): the slot, whether there is enough
 *  feedback, whether a /train runs already, what to say when there is not enough (text), and what to ask (question). */
export type TrainPlan = { slot: string; enough: boolean; running?: boolean; text: string; question: string };

/** True while the process running the /train in retrain.json d (its pid) is still running (ct/retrain.py alive). */
export function retrainAlive(d: Record<string, any>): boolean {
  if (!Number.isInteger(d.pid) || d.pid <= 0) return false;
  try { process.kill(d.pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
}

/** The newest /train's record (retrain.json), or {} before the first or when it cannot be read. */
export function readRetrain(file = RETRAIN_FILE): Record<string, any> {
  try {
    const d = JSON.parse(readFileSync(file, "utf8"));
    return d && typeof d === "object" ? d : {};
  } catch { return {}; }
}

/** Add a record (the folder is made private to the person). */
export function appendFeedback(r: FeedbackRecord, file = FEEDBACK_FILE): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, JSON.stringify(r) + "\n");
}

/** The newest records as a numbered list (newest first), and the ids in that order, for /feedback forget N. */
export function listFeedback(records: FeedbackRecord[]): { text: string; ids: string[] } {
  const shown = records.slice(-SHOWN).reverse();
  if (!shown.length) return { text: "No feedback yet. After an answer: /good, /bad WHY, /better THE REPLY YOU WANTED, /pref RULE.", ids: [] };
  const lines = shown.map((r, i) => `${i + 1}. ${r.rating.padEnd(6)} ${r.time.slice(0, 10)} ${r.prompt.slice(0, 60).replace(/\s+/g, " ")}` +
    (r.note ? ` (${r.note.slice(0, 40)})` : ""));
  return { text: `${records.length} feedback records, newest first:\n${lines.join("\n")}\n/feedback forget N deletes one.`, ids: shown.map((r) => r.id) };
}

/** Delete the Nth record of the last list shown; returns what was done. */
export function forgetFeedback(n: number, shownIds: string[], file = FEEDBACK_FILE): string {
  const id = shownIds[n - 1];
  if (!id) return shownIds.length ? `Give a number from 1 to ${shownIds.length}.` : "List them first: /feedback";
  const all = readFeedback(file);
  const kept = all.filter((r) => r.id !== id);
  if (kept.length === all.length) return `${id} is already gone.`;
  writeFileSync(file + ".tmp", kept.map((r) => JSON.stringify(r) + "\n").join(""));
  renameSync(file + ".tmp", file);
  return `Deleted ${id}.`;
}

/** The active rules for the system prompt (plus a rule under test: COS_TRAIN_TRY), from cos-train; "" when none. */
export async function rulesNote(exec: Exec, tryId = process.env.COS_TRAIN_TRY ?? "", bin = COS_TRAIN): Promise<string> {
  if (!existsSync(bin)) return "";
  const r = await exec(bin, ["rules", "note", ...(tryId ? ["--try", tryId] : [])], 15_000);
  return r.code === 0 ? r.out.trim() : "";
}

/** The train mode's tools: what each runs, whether it must ask the person first, and how long it may take. */
export type ToolSpec = {
  name: string; description: string; ask?: (p: Record<string, any>) => string; timeout: number;
  args: (p: Record<string, any>) => string[];
};
export const TOOLS: ToolSpec[] = [
  { name: "feedback_summary", timeout: 30_000, description: "Summarise the person's feedback: counts by rating, assistant and mode, the /bad notes that are not rules yet (with their ids and questions), and how many records a dataset could use.",
    args: () => ["feedback", "summary"] },
  { name: "rule_draft", timeout: 300_000, description: "Turn /bad notes into proposed rules: the model writes one general rule per question from the notes, tested later on that very question. ids (fb-N) picks notes; without ids every /bad note that is not a rule yet.",
    args: (p) => ["rules", "from-feedback", ...((p.ids ?? []) as string[])] },
  { name: "rule_list", timeout: 30_000, description: "List the rules: proposed, active or retired, and whether each passed its test.",
    args: () => ["rules", "list"] },
  { name: "rule_propose", timeout: 30_000, description: "Propose a rule (one sentence COS should follow). Optional check: must / must_not regexes the answers must (not) match; without one the model judges answers against the rule. Optional prompts to test it on.",
    args: (p) => ["rules", "propose", ...(p.must ? ["--must", p.must] : []), ...(p.must_not ? ["--must-not", p.must_not] : []),
      ...(p.prompts ?? []).flatMap((x: string) => ["--prompt", x]), "--source", "train", "--", p.text] },
  { name: "rule_test", timeout: 3_600_000, description: "Test a proposed rule: COS answers the test prompts with it, each answer is checked, then the quick eval set must not get worse. A rule drafted from a /bad note shows the answer before and after on that question. Takes minutes.",
    args: (p) => ["rules", "test", p.id] },
  { name: "rule_activate", timeout: 30_000, description: "Make a tested rule active, so it reaches every conversation (asks the person). retire=true takes an active rule out.",
    ask: (p) => p.retire ? `Retire ${p.id}? COS stops following it.` : `Activate ${p.id}? COS follows it in every conversation from the next one.`,
    args: (p) => ["rules", p.retire ? "retire" : "activate", p.id] },
  { name: "dataset_build", timeout: 1_800_000, description: "Build a training dataset for one assistant (slot core|fast|abl|uabl) from the feedback: redacted, linted for refusal and hedging, split by session. replay/preserve add answers the served model writes itself.",
    args: (p) => ["dataset", "build", "--slot", p.slot, ...(p.replay ? ["--replay", String(p.replay)] : []), ...(p.preserve ? ["--preserve", String(p.preserve)] : [])] },
  { name: "job_create", timeout: 120_000, description: "Create a LoRA training job from a dataset: method sft|dpo, target local (this GPU, the slot's own GGUF) or colab (writes a notebook bundle the person uploads; asks first). rank, lr, epochs and max_steps are optional recipe settings.",
    ask: (p) => p.target === "colab" ? `Write a Colab bundle with your conversations (redacted) from ${p.dataset}? You upload it to Google Colab yourself.` : "",
    args: (p) => ["job", "create", "--slot", p.slot, "--method", p.method, "--dataset", p.dataset, "--target", p.target ?? "local",
      ...(p.rank ? ["--rank", String(p.rank)] : []), ...(p.lr ? ["--lr", String(p.lr)] : []),
      ...(p.epochs ? ["--epochs", String(p.epochs)] : []),
      ...(p.max_steps ? ["--max-steps", String(p.max_steps)] : []), "--yes"] },
  { name: "job_run", timeout: 3_600_000, description: "Start a local training job in the background (asks the person: it installs the trainer on first use and stops the model server until training ends; a notification says when).",
    ask: (p) => `Train ${p.id} now? The model server stops until it finishes (COS cannot answer meanwhile); the first job also installs PyTorch and Unsloth (several GB).`,
    args: (p) => ["job", "run", p.id, "--yes"] },
  { name: "job_status", timeout: 30_000, description: "The training jobs and their status, or one job (id) in detail.",
    args: (p) => (p.id ? ["job", "show", p.id] : ["job", "list"]) },
  { name: "job_eval", timeout: 7_200_000, description: "Evaluate a trained job (asks the person: the model server runs the candidate for about half an hour). Preference on held-back conversations, refusals, drift and capability must all pass before it can be deployed.",
    ask: (p) => `Evaluate ${p.id} now? The model server runs the candidate for about half an hour (COS cannot answer meanwhile), then your profile comes back.`,
    args: (p) => ["eval", p.id, "--yes"] },
  { name: "deploy", timeout: 300_000, description: "Deploy a job that passed job_eval as a tuned assistant in the model picker (asks the person). A job that has not passed is refused.",
    ask: (p) => `Deploy ${p.id} as "${p.name}" and make it the default assistant? /training rollback undoes it.`,
    args: (p) => ["deploy", p.id, "--name", p.name, "--yes"] },
  { name: "rollback", timeout: 300_000, description: "Undo the newest deployment (asks the person).",
    ask: () => "Undo the newest deployment? The assistant it replaced comes back.",
    args: () => ["rollback", "--yes"] },
];

const TRAIN_TOOLS = TOOLS.map((t) => t.name);

/** Steps only the person starts (with /training): they need the person's own words (a result file, an override) or
 *  check the trainer itself, so the train mode's model is not offered them. */
export const PERSON_STEPS: ToolSpec[] = [
  { name: "training_status", timeout: 120_000, description: "feedback, rules, the trainer, jobs and deployments", args: () => ["status"] },
  { name: "deployed_list", timeout: 30_000, description: "the tuned assistants deployed", args: () => ["deployed"] },
  { name: "job_import", timeout: 600_000, description: "a Colab job's result zip, as its trained adapter",
    args: (p) => ["job", "import", p.id, p.zip] },
  { name: "deploy_force", timeout: 300_000, description: "deploy a job that has not passed its evaluation",
    ask: (p) => `Deploy ${p.id} as "${p.name}" without a passed evaluation, and make it the default assistant? /training rollback undoes it.`,
    args: (p) => ["deploy", p.id, "--name", p.name, "--force", "--yes"] },
  { name: "venv", timeout: 3_600_000, description: "make the trainer's Python environment",
    ask: () => "Make the trainer's environment now? It downloads PyTorch and Unsloth (several GB).", args: () => ["venv", "--yes"] },
  { name: "selftest", timeout: 600_000, description: "check the ablation hooks in the trainer's environment", args: () => ["selftest"] },
];
const SPECS = new Map([...TOOLS, ...PERSON_STEPS].map((t) => [t.name, t]));
const LIST_WIDTH = 30;                                               // the usage column of /training's step list

const RULE_ID = /^rule-\d+$/, JOB_ID = /^job-\d+$/, DATASET_ID = /^ds-\d+$/, FEEDBACK_ID = /^fb-\d+$/;
const SLOTS = ["core", "fast", "abl", "uabl"], METHODS = ["sft", "dpo"], TARGETS = ["local", "colab"];
/** One /training step: the spec it runs (forced: the one --force runs), the options it takes, its usage, what it does,
 *  whether it is long (it runs in the background, one long step at a time: it takes minutes, uses the GPU or switches
 *  the model server), and how the words after its name become the spec's parameters (null when they do not fit). */
type Step = {
  spec: string; forced?: string; options?: string[]; usage: string; what: string; long?: boolean;
  parse: (words: string[], opts: Record<string, string[]>) => Record<string, any> | null;
};
const noWords = (w: string[]) => (w.length ? null : {});
const oneId = (re: RegExp, extra: Record<string, any> = {}) => (w: string[]) => (w.length === 1 && re.test(w[0]) ? { id: w[0], ...extra } : null);
const first = (o: Record<string, string[]>, k: string) => o[k]?.[0];
export const STEPS: Record<string, Step> = {
  status: { spec: "training_status", usage: "status", what: "feedback, rules, the trainer, jobs and deployments", parse: noWords },
  feedback: { spec: "feedback_summary", usage: "feedback", what: "what your ratings say, and the /bad notes not yet a rule", parse: noWords },
  rules: { spec: "rule_list", usage: "rules", what: "every rule and its test", parse: noWords },
  draft: { spec: "rule_draft", long: true, usage: "draft [fb-N ...]", what: "a rule from each question's /bad notes",
    parse: (w) => (w.every((x) => FEEDBACK_ID.test(x)) ? { ids: w } : null) },
  propose: { spec: "rule_propose", options: ["must", "must-not", "prompt"], usage: "propose RULE [--must RE] [--must-not RE] [--prompt P]...",
    what: "a rule of your own, to test", parse: (w, o) => (w.length ? { text: w.join(" "), must: first(o, "must"), must_not: first(o, "must-not"), prompts: o.prompt } : null) },
  test: { spec: "rule_test", long: true, usage: "test rule-N", what: "COS answers with the rule, checked (minutes)", parse: oneId(RULE_ID) },
  activate: { spec: "rule_activate", usage: "activate rule-N", what: "a tested rule, in every conversation", parse: oneId(RULE_ID) },
  retire: { spec: "rule_activate", usage: "retire rule-N", what: "take a rule out", parse: oneId(RULE_ID, { retire: true }) },
  dataset: { spec: "dataset_build", long: true, options: ["replay", "preserve"], usage: "dataset core|fast|abl|uabl [--replay N] [--preserve N]",
    what: "training data from your feedback", parse: (w, o) => (w.length === 1 && SLOTS.includes(w[0]) ? { slot: w[0], replay: first(o, "replay"), preserve: first(o, "preserve") } : null) },
  job: { spec: "job_create", options: ["rank", "lr", "epochs", "max-steps"],
    usage: "job SLOT sft|dpo ds-N [local|colab] [--rank R] [--lr X] [--epochs N] [--max-steps N]", what: "a training job from a dataset",
    parse: (w, o) => ((w.length === 3 || w.length === 4) && SLOTS.includes(w[0]) && METHODS.includes(w[1]) && DATASET_ID.test(w[2]) && (!w[3] || TARGETS.includes(w[3]))
      ? { slot: w[0], method: w[1], dataset: w[2], target: w[3] ?? "local", rank: first(o, "rank"), lr: first(o, "lr"), epochs: first(o, "epochs"), max_steps: first(o, "max-steps") }
      : null) },
  run: { spec: "job_run", long: true, usage: "run job-N", what: "train it on this GPU (the model server stops meanwhile)", parse: oneId(JOB_ID) },
  jobs: { spec: "job_status", usage: "jobs [job-N]", what: "the jobs, or one in detail", parse: (w) => (w.length ? oneId(JOB_ID)(w) : {}) },
  import: { spec: "job_import", long: true, usage: "import job-N ZIP", what: "a Colab job's result",
    parse: (w) => (w.length === 2 && JOB_ID.test(w[0]) ? { id: w[0], zip: w[1].startsWith("~/") ? join(homedir(), w[1].slice(2)) : w[1] } : null) },
  eval: { spec: "job_eval", long: true, usage: "eval job-N", what: "the evaluation a job must pass to be deployed (about half an hour)", parse: oneId(JOB_ID) },
  deploy: { spec: "deploy", long: true, forced: "deploy_force", options: ["force"], usage: "deploy job-N NAME [--force]", what: "make it your assistant",
    parse: (w) => (w.length === 2 && JOB_ID.test(w[0]) ? { id: w[0], name: w[1] } : null) },
  rollback: { spec: "rollback", long: true, usage: "rollback", what: "undo the newest deployment", parse: noWords },
  deployed: { spec: "deployed_list", usage: "deployed", what: "the tuned assistants", parse: noWords },
  venv: { spec: "venv", long: true, usage: "venv", what: "make the trainer's environment (several GB)", parse: noWords },
  selftest: { spec: "selftest", long: true, usage: "selftest", what: "check the trainer's ablation hooks", parse: noWords },
};
const FLAGS = new Set(["force"]);                                    // options without a value

/** The steps, one per line (a long usage puts what it does on the next line), as /training alone shows them. */
export function stepList(): string {
  return ["Training steps (/training STEP); the cycle runs top to bottom:",
    ...Object.values(STEPS).map((s) => (s.usage.length < LIST_WIDTH ? `  ${s.usage.padEnd(LIST_WIDTH)}${s.what}`
      : `  ${s.usage}\n  ${"".padEnd(LIST_WIDTH)}${s.what}`))].join("\n");
}

/** The words of a /training line: whitespace separates them, and "double" or 'single' quotes keep spaces in one. */
export function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/** What a /training line runs: the spec, its parameters and whether it is a long step, or the text to show instead
 *  (the step list, or the usage of a step whose words do not fit). */
export function planStep(line: string): { spec: ToolSpec; params: Record<string, any>; long: boolean } | string {
  const w = words(line);
  if (!w.length) return stepList();
  const step = STEPS[w[0].toLowerCase()];
  if (!step) return `There is no training step "${w[0]}".\n${stepList()}`;
  const usage = `usage: /training ${step.usage}`;
  const positional: string[] = [];
  const opts: Record<string, string[]> = {};
  for (let i = 1; i < w.length; i++) {
    if (!w[i].startsWith("--")) { positional.push(w[i]); continue; }
    const key = w[i].slice(2);
    if (!step.options?.includes(key)) return usage;
    if (FLAGS.has(key)) { opts[key] = ["yes"]; continue; }
    if (i + 1 >= w.length) return usage;
    opts[key] = [...(opts[key] ?? []), w[++i]];
  }
  const params = step.parse(positional, opts);
  if (!params) return usage;
  return { spec: SPECS.get(opts.force && step.forced ? step.forced : step.spec)!, params, long: !!step.long };
}

/** The step names that start with what is typed, for Pi's completion menu (null once a step name is complete). */
export function stepCompletions(prefix: string): Array<{ value: string; label: string; description: string }> | null {
  const typed = prefix.trimStart();
  if (/\s/.test(typed)) return null;
  return Object.entries(STEPS).filter(([name]) => name.startsWith(typed.toLowerCase()))
    .map(([name, s]) => ({ value: name, label: name, description: `${s.usage}: ${s.what}` }));
}

/** A tool's result as the person reads it: the prefixes written for the model become plain words. */
export function forPerson(text: string): string {
  if (text.startsWith("DECLINED")) return "Nothing done.";
  return text.replace(/^FAILED \(exit \d+\): /, "Failed: ");
}

/** Run one tool: ask the person when it must (refused without a user interface), then cos-train (--json for the
 *  model; json: false gives the text a person reads). */
export async function runTool(spec: ToolSpec, params: Record<string, any>, deps: {
  exec: Exec; hasUI: boolean; confirm: (title: string, message: string) => Promise<boolean>; bin?: string;
  signal?: AbortSignal; json?: boolean;
}): Promise<string> {
  if (deps.signal?.aborted) return `ABORTED: ${spec.name} was stopped.`;
  const bin = deps.bin ?? COS_TRAIN;
  const question = spec.ask?.(params) ?? "";
  if (question) {
    if (!deps.hasUI) return `REFUSED: ${spec.name} needs the person's agreement, and there is no one to ask here.`;
    if (!(await deps.confirm("COS training", question))) return `DECLINED: the person said no to ${spec.name}. Do not try again unless they ask.`;
    if (deps.signal?.aborted) return `ABORTED: ${spec.name} was stopped.`;
  }
  if (!existsSync(bin)) return "cos-train is not installed: run install.sh";
  const r = await deps.exec(bin, [...(deps.json === false ? [] : ["--json"]), "--in-cos", ...spec.args(params)], spec.timeout, deps.signal);
  if (deps.signal?.aborted) return `ABORTED: ${spec.name} was stopped.`;
  const out = (r.code === 0 ? (r.out ?? "") : [r.out, r.err].filter(Boolean).join("\n")).trim();
  return (r.code === 0 ? "" : `FAILED (exit ${r.code}): `) + (out.length > 6000 ? out.slice(0, 6000) + "\n...[truncated]" : out || "(no output)");
}

/** Register the commands, the rules note, the exchange tracking and the train mode's tools with Pi. params holds each
 *  tool's parameter schema (index.ts builds them with typebox; tests pass empty ones). */
export function wire(pi: any, params: Record<string, unknown>): void {
  let last = freshExchange();
  let current = freshExchange();
  let runFailed = false;
  let trainToolsApplied: boolean | null = null;
  let note = "";                                                    // the active rules, as the system prompt holds them
  let rulesChangedAt = -1;                                          // rules.jsonl's change time when note was read
  let retryOf = "";                                                 // the /bad whose answer is being given again
  let retryText = "";                                               // the message that asks for it (retryPrompt)
  let shownIds: string[] = [];
  let uiCtx: any = null;                                            // the newest context with a UI: background steps report through it
  let busy = "";                                                    // the long /training step running in the background
  const seen = (ctx: any) => { if (ctx?.ui) uiCtx = ctx; };
  // a captured context goes stale after /new; a background step's report is then dropped, never thrown
  const report = (text: string, kind: "info" | "warning") => { try { uiCtx?.ui.notify(text, kind); } catch { /* stale */ } };
  const showBusy = (text: string | undefined, key = "training") => { try { uiCtx?.ui.setStatus?.(key, text); } catch { /* stale */ } };
  // a running /train is watched until it ends (or its process is gone: interrupted): its stage in the status line,
  // then its outcome once, in cos-train's words (cos-train train --status)
  let watch: ReturnType<typeof setInterval> | null = null;
  let shownStage = "";
  const watchRetrain = () => {
    if (watch) return;
    const look = () => {
      const d = readRetrain();
      if (!d.stage) return;
      if (!RETRAIN_ENDED.includes(d.stage) && retrainAlive(d)) {
        if (d.stage !== shownStage) { shownStage = d.stage; showBusy(`/train: ${d.stage}`, "retrain"); }
        return;
      }
      if (watch) clearInterval(watch);
      watch = null; shownStage = "";
      showBusy(undefined, "retrain");
      const kind = d.stage === "done" && d.deployed ? "info" : "warning";
      void exec(COS_TRAIN, ["--in-cos", "train", "--status"], 30_000).then((r) => report(r.out.trim() || `/train ${d.stage}.`, kind));
    };
    watch = setInterval(look, RETRAIN_WATCH_MS);
    watch.unref?.();
  };
  const exec: Exec = async (cmd: string, args: string[], timeout: number, signal?: AbortSignal) => {
    try {
      const r = await pi.exec(cmd, args, { timeout, ...(signal ? { signal } : {}) });
      return { code: r.code ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
    } catch (e) {
      if (signal?.aborted) return { code: 130, out: "", err: `${cmd}: aborted` };
      return { code: 127, out: "", err: `${cmd} failed to run: ${e instanceof Error ? e.message : String(e)}` };
    }
  };
  // the rules are read again whenever rules.jsonl changed: activated in the train mode, by /pref, or in another
  // conversation (the panel's warm one stays open for hours)
  const refreshNote = async (force = false) => {
    const at = changedAt(RULES_FILE);
    if (!force && at === rulesChangedAt) return;
    rulesChangedAt = at;
    note = await rulesNote(exec);
  };

  pi.on("session_start", async (_event: unknown, ctx: any) => {
    seen(ctx);
    last = freshExchange(); current = freshExchange(); shownIds = []; runFailed = false; retryOf = ""; retryText = "";
    trainToolsApplied = null;
    await refreshNote(true);
    const d = readRetrain();
    if (d.stage && !RETRAIN_ENDED.includes(d.stage) && retrainAlive(d)) watchRetrain();  // started elsewhere, or before /new
  });

  // the train mode's tools are offered only in the train mode, so other modes' prompts stay short
  pi.events?.on(MODE_EVENT, (data: unknown) => {
    const d = (data ?? {}) as { mode?: string; packs?: string[] };
    current.mode = d.mode ?? ""; current.packs = d.packs ?? [];
    const wanted = d.mode === "train";
    if (trainToolsApplied === wanted) return;                       // avoid rewriting the prompt head on every prompt
    try {
      const active = (pi.getActiveTools() as string[]).filter((t) => !TRAIN_TOOLS.includes(t));
      pi.setActiveTools(wanted ? [...active, ...TRAIN_TOOLS] : active);
      trainToolsApplied = wanted;
    } catch { /* tool API mismatch: the tools stay as they are */ }
  });

  pi.on("before_agent_start", async (event, ctx: any) => {
    seen(ctx);
    await refreshNote();
    const systemPrompt = withRules(event.systemPrompt, note);
    if (process.env.COS_TRAIN_DUMP_PROMPT) {
      try { writeFileSync(process.env.COS_TRAIN_DUMP_PROMPT, systemPrompt); } catch { /* best-effort */ }
    }
    if (event.messageType === "user") {
      // only the retry message itself answers the /bad again: Pi reports a failed send nowhere, so any other
      // question that comes first is an ordinary one
      const revises = retryOf && event.prompt === retryText ? retryOf : "";
      current = { ...freshExchange(event.prompt ?? ""), mode: current.mode, packs: current.packs, context: contextOf(last), revises };
      retryOf = ""; retryText = "";
      runFailed = false;
    }
    return note ? { systemPrompt } : undefined;
  });
  // the rules again beside each question, as the model reads it (nothing is stored)
  pi.on("context", async (event) => {
    const reminder = rulesReminder(note);
    return reminder ? { messages: remind(event.messages, reminder) } : undefined;
  });
  pi.on("tool_result", async (event) => {
    current.tools.push(event.toolName);
    if (SEARCH_TOOLS.has(event.toolName) && !searchFailed(event)) current.searched = true;
    return undefined;
  });
  pi.on("message_end", async (event) => {
    const m = event.message as { role?: string; content?: unknown; stopReason?: string };
    if (m?.role !== "assistant" || !Array.isArray(m.content)) return undefined;
    if (m.stopReason === "error" || m.stopReason === "aborted") { runFailed = true; current.reply = ""; return undefined; }
    if (m.stopReason === "toolUse" || m.stopReason === "pending" || m.stopReason === "deferred") {
      current.reply = "";                                           // a preamble before tools is not the answer
      return undefined;
    }
    const t = (m.content as Array<{ type?: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n").trim();
    if (t) current.reply = t;
    return undefined;
  });
  pi.on("agent_before_settle", async (event) => {
    const outcome = (event as { outcome?: string }).outcome;
    if (outcome && outcome !== "completed") runFailed = true;
    return undefined;
  });
  pi.on("agent_settled", async (event) => {
    if ((event as { aborted?: boolean }).aborted || runFailed || !current.prompt || !current.reply) return;
    last = { ...current, complete: true };
  });

  // a rating is recorded; a /bad with its reason then offers to answer again with that fixed, and a /good on the
  // answer given again pairs the two answers for training
  const record = (rating: "good" | "bad" | "better") => async (args: string, ctx: any) => {
    const r = makeRecord(rating, args, last, {
      model: ctx.model?.id ?? "", session: ctx.sessionManager?.getSessionFile?.() ?? "", now: new Date(), existing: readFeedback(),
      taken: ruleSourceIds(),
    });
    if (typeof r === "string") { ctx.ui.notify(r, "warning"); return; }
    appendFeedback(r);
    if (rating === "bad" && r.note && ctx.hasUI && ctx.isIdle?.() !== false
        && await ctx.ui.confirm("COS", `Answer again, fixing this: ${r.note.slice(0, 200)}?`)) {
      retryOf = r.id; retryText = retryPrompt(r.note);
      try {
        pi.sendUserMessage(retryText);
        ctx.ui.notify(`Noted (${r.id}). If the new answer is right, /good teaches COS the difference.`, "info");
        return;
      } catch {
        retryOf = ""; retryText = "";                               // not sent: the next question is not a retry
      }
    }
    const next = rating === "bad"
      ? (r.note ? "Saved for /train, which fixes this answer by your reason and learns from it (/pref RULE sets a rule "
        + "instead; /training draft turns the reason into a rule to test)." : "Say why (/bad WHY): /train can only learn from a reason.")
      : r.revises ? `Paired with ${r.revises}: this answer over the one you rated bad. Saved for /train.` : "Saved for /train.";
    ctx.ui.notify(`Noted (${r.id}, ${rating}). ${next}`, "info");
  };
  pi.registerCommand("good", { description: "The last answer was good (usage: /good [what was good])", handler: record("good") });
  pi.registerCommand("bad", { description: "The last answer was not good (usage: /bad [why])", handler: record("bad") });
  pi.registerCommand("better", { description: "The reply you wanted instead of the last one (usage: /better REPLY)", handler: record("better") });

  // /train: the feedback saved so far becomes new weights, in the background (cos-train train)
  pi.registerCommand("train", {
    description: "Retrain the model's weights from your feedback (/good, /better, /bad WHY): /train [core|fast|abl|uabl], /train status",
    getArgumentCompletions: (prefix: string) => ["status", ...SLOTS].filter((w) => w.startsWith(prefix.trim()))
      .map((w) => ({ value: w, label: w })),
    handler: async (args: string, ctx: any) => {
      seen(ctx);
      const want = trainArgs(args);
      if (typeof want === "string") { ctx.ui.notify(want, "warning"); return; }
      if (want.action === "status") {
        const r = await exec(COS_TRAIN, ["--in-cos", "train", "--status"], 30_000);
        ctx.ui.notify((r.code === 0 ? r.out : [r.out, r.err].filter(Boolean).join("\n")).trim() || "No /train has run yet.", "info");
        return;
      }
      if (busy) { ctx.ui.notify(`${busy} is still running: /train when it has finished.`, "warning"); return; }
      const r = await exec(COS_TRAIN, ["--json", "--in-cos", "train", "--plan", ...(want.slot ? ["--slot", want.slot] : [])], 60_000);
      let plan: TrainPlan;
      try { plan = JSON.parse(r.out); } catch {
        ctx.ui.notify(`/train could not read your feedback: ${[r.out, r.err].filter(Boolean).join("\n").trim().slice(0, 300) || "no response"}`, "warning");
        return;
      }
      if (plan.running) { ctx.ui.notify("A /train is already running: its outcome is shown when it ends (/train status).", "warning"); watchRetrain(); return; }
      if (!plan.enough) { ctx.ui.notify(plan.text, "warning"); return; }
      if (!ctx.hasUI) { ctx.ui.notify("/train needs your agreement, and there is no one to ask here: run cos-train train.", "warning"); return; }
      if (!(await ctx.ui.confirm("COS /train", plan.question))) { ctx.ui.notify("Nothing done.", "info"); return; }
      const started = await exec(COS_TRAIN, ["--in-cos", "train", "--slot", plan.slot, "--yes"], 60_000);
      if (started.code !== 0) {
        ctx.ui.notify(`/train did not start: ${[started.out, started.err].filter(Boolean).join("\n").trim().slice(0, 300) || "no response"}`, "warning");
        return;
      }
      ctx.ui.notify(started.out.trim(), "info");
      showBusy("/train: starting", "retrain");
      watchRetrain();
    },
  });

  pi.registerCommand("pref", {
    description: "A rule for every answer, e.g. /pref Give units with every number (a rule in the prompt, not training: /train changes the weights)",
    handler: async (args: string, ctx: any) => {
      const text = args.trim();
      if (!text) { ctx.ui.notify("usage: /pref RULE", "warning"); return; }
      const r = await exec(COS_TRAIN, ["--json", "rules", "propose", "--source", "pref", "--", text], 30_000);
      let id = "";
      try { id = JSON.parse(r.out).id ?? ""; } catch { /* reported below */ }
      if (r.code !== 0 || !id) {
        const why = [r.out, r.err].filter(Boolean).join("\n").trim().slice(0, 300) || "no rule id";
        ctx.ui.notify(`The rule was not saved: ${why}`, "warning"); return;
      }
      const now = ctx.hasUI && await ctx.ui.confirm("COS rule", `Use "${text}" from now on, untested? (No: keep it proposed; /training test ${id} tests it first.)`);
      if (now) {
        const activated = await exec(COS_TRAIN, ["rules", "activate", id, "--force"], 30_000);
        if (activated.code !== 0) {
          const why = [activated.out, activated.err].filter(Boolean).join("\n").trim().slice(0, 300) || "no response";
          ctx.ui.notify(`The rule was not activated: ${why}`, "warning"); return;
        }
        await refreshNote(true);
        ctx.ui.notify(`${id} is active from your next question.`, "info");
      } else {
        ctx.ui.notify(`${id} proposed. Test it with: /training test ${id}`, "info");
      }
    },
  });

  // every training step, run by the person with no model involved: the same specs as the train mode's tools
  pi.registerCommand("training", {
    description: "Run a training step yourself, no model involved: /training STEP (/training alone lists the steps)",
    getArgumentCompletions: (prefix: string) => stepCompletions(prefix),
    handler: async (args: string, ctx: any) => {
      seen(ctx);
      const plan = planStep(args);
      if (typeof plan === "string") { ctx.ui.notify(plan, args.trim() ? "warning" : "info"); return; }
      const { spec, params, long } = plan;
      if (long && busy) { ctx.ui.notify(`${busy} is still running: one long step at a time.`, "warning"); return; }
      const done = runTool(spec, params, {
        exec, hasUI: ctx.hasUI, json: false, confirm: (title: string, message: string) => ctx.ui.confirm(title, message),
      }).then(async (text) => {
        if (spec.name === "rule_activate" && !/^(?:FAILED|DECLINED)/.test(text)) await refreshNote(true);
        report(forPerson(text), /^FAILED/.test(text) ? "warning" : "info");
      }).catch((e) => report(`Failed: ${e instanceof Error ? e.message : String(e)}`, "warning"));
      if (!long) { await done; return; }
      busy = `/training ${args.trim()}`;
      showBusy(`training: ${args.trim()}`);
      void done.finally(() => { busy = ""; showBusy(undefined); });
    },
  });

  pi.registerCommand("feedback", {
    description: "Your newest feedback records (/feedback forget N deletes one)",
    handler: async (args: string, ctx: any) => {
      const m = args.trim().match(/^forget\s+(\d+)$/);
      if (m) {
        const result = forgetFeedback(Number(m[1]), shownIds);
        ctx.ui.notify(result, "info");
        if (result.startsWith("Deleted ")) shownIds = [];
        return;
      }
      const l = listFeedback(readFeedback());
      shownIds = l.ids;
      ctx.ui.notify(l.text, "info");
    },
  });

  for (const spec of TOOLS)
    pi.registerTool({
      name: spec.name,
      label: spec.name.replace("_", " "),
      description: spec.description,
      parameters: params[spec.name],
      defaultActive: false,
      async execute(_id: string, p: Record<string, any>, signal: AbortSignal | undefined, _u: unknown, ctx: any) {
        const text = await runTool(spec, p, {
          exec, hasUI: ctx.hasUI, signal, confirm: (title: string, message: string) => ctx.ui.confirm(title, message, { signal }),
        });
        if (spec.name === "rule_activate" && !/^(?:FAILED|DECLINED|REFUSED|ABORTED)/.test(text)) await refreshNote(true);
        return { content: [{ type: "text" as const, text }], details: {} };
      },
    });
}

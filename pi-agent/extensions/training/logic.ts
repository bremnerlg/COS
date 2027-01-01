/**
 * training logic: the /train command and wire(), which registers it with Pi. It is tested with a fake Pi, a temporary
 * folder, a fake exec and fake dialogs.
 *
 * Feedback records go to feedback.jsonl in the training folder (~/.local/share/cos/training, or COS_TRAIN_HOME). Only
 * the person's words and COS's final replies are kept, with the turn before the question (so a follow-up keeps what
 * it refers to): attachments from the panel and tool output never are (a tool result can hold text from the person's
 * folders or books). Everything else (the examples written from them, datasets, jobs, deployment) is cos-train's,
 * which /train runs with --json --in-cos (so the next step it suggests is named as a /train command).
 *
 * /train, in the order the person uses it: good, bad and better rate the last answer; synthesize [N] [FEEDBACK...|all|select]
 * has the model write N new examples (synthesizeArgs) and reviews them with the person (cos-train review: approve,
 * correct, skip, discard): of each piece of feedback not yet read; of the feedback named (its number in /train list
 * or its id, fb-3), again with new questions when it has examples already; of every piece of feedback with the
 * person's words in turn (all); or of the one picked from a menu (select). run starts cos-train's background run (data built, an
 * adapter trained and evaluated), shown in the status line until it ends; status, cancel, deploy and undo follow it
 * (deploy and undo, which switch the model server, wait until it has ended); list and forget handle the records (no
 * forget while a run goes: it may be training on them). forget all deletes every record and the examples written from them, so no later
 * adapter is trained on them; forget user deletes only the person's records, forget synthetic only the examples (all
 * of them, those written from feedback, or those of one rule).
 * Rules are not part of training: /pref (the pref extension) makes them and puts them in every answer.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { get as getSetting } from "../options/settings.ts";
import type { Page, Row } from "../options/menu.ts";
import { PAGE_EVENT } from "../options/panel.ts";

export const TRAIN_HOME = process.env.COS_TRAIN_HOME || join(homedir(), ".local/share/cos/training");
export const FEEDBACK_FILE = join(TRAIN_HOME, "feedback.jsonl");
export const PROPOSALS_FILE = join(TRAIN_HOME, "proposals.jsonl");    // cos-train's review of the feedback (ct/paths.py PROPOSALS)
export const SYNTHETIC_FILE = join(TRAIN_HOME, "synthetic.jsonl");    // the examples approved in that review (ct/paths.py SYNTHETIC)
export const FORGET_ALL = "all";                                     // /train forget all
export const COS_TRAIN = join(homedir(), ".local/bin/cos-train");
const MODE_EVENT = "cos:mode";                                      // the cartridges extension's mode for each prompt
export const SHOWN = 10;                                             // records /train list shows
const MAX_TEXT = 8000;                                               // characters kept of a prompt or reply
const MAX_NOTE = 1000;                                               // characters kept of a good or bad note

/** One turn of the conversation before a rated question, as a record keeps it. */
export type Turn = { role: "user" | "assistant"; content: string };
/** The last exchange: what the person asked and what COS answered, with the context a record keeps. */
export type Exchange = {
  prompt: string; reply: string; tools: string[]; searched: boolean; mode: string; packs: string[]; complete: boolean;
  context: Turn[];
};
/** One feedback record (see cartridges/train/ct/feedback.py); revises is only in records made before /train. */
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
  ({ prompt, reply: "", tools: [], searched: false, mode: "", packs: [], complete: false, context: [] });

/** The turn a new question follows: the last finished exchange's question (attachments stripped) and answer, or []
 *  when there is none. */
export function contextOf(last: Exchange): Turn[] {
  if (!last.complete || !last.prompt || !last.reply) return [];
  return [{ role: "user", content: stripAttachments(last.prompt).slice(0, MAX_TEXT) }, { role: "assistant", content: last.reply.slice(0, MAX_TEXT) }];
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

/** The feedback ids that proposals.jsonl names as a proposal's feedback (cos-train review): they stay taken after
 *  their records are forgotten, so a new record never takes the id of one a proposal was made from. */
export function proposalFeedbackIds(file = PROPOSALS_FILE): string[] {
  return readFeedback(file).flatMap((e: any) => (Array.isArray(e?.feedback) ? e.feedback.map(String) : []))
    .filter((x: string) => /^fb-\d+$/.test(x));
}

/** The record for the last exchange, or why there is none to rate. Its id is one past every id still recorded,
 *  named by an older record's revises, or in taken (a proposal's feedback), so a forgotten record's id is never given
 *  again. */
export function makeRecord(
  rating: FeedbackRecord["rating"], text: string, ex: Exchange,
  meta: { model: string; session: string; now: Date; existing: FeedbackRecord[]; taken?: string[] },
): FeedbackRecord | string {
  if (!ex.complete || !ex.prompt || !ex.reply) return "There is no finished answer to rate yet: ask something first.";
  if (rating === "better" && !text.trim()) return "usage: /train better THE REPLY YOU WANTED";
  const ids = [...meta.existing.flatMap((r) => [r.id, r.revises ?? ""]), ...(meta.taken ?? [])];
  const n = Math.max(0, ...ids.map((id) => Number(String(id).replace(/^fb-/, "")) || 0)) + 1;
  return {
    v: 1, id: `fb-${n}`, time: meta.now.toISOString(), rating,
    note: rating === "better" ? "" : text.trim().slice(0, MAX_NOTE), correction: rating === "better" ? text.trim().slice(0, MAX_TEXT) : "",
    prompt: stripAttachments(ex.prompt).slice(0, MAX_TEXT), reply: ex.reply.slice(0, MAX_TEXT),
    model: meta.model, profile: profileOf(meta.model), mode: ex.mode, packs: ex.packs, session: sessionKey(meta.session),
    tools: [...new Set(ex.tools)], searched: ex.searched,
    ...(ex.context.length ? { context: ex.context } : {}),
  };
}

/** Add a record (the folder is made private to the person). */
export function appendFeedback(r: FeedbackRecord, file = FEEDBACK_FILE): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, JSON.stringify(r) + "\n");
}

/** The newest records as a numbered list (newest first), and the ids in that order, for /train forget N. */
export function listFeedback(records: FeedbackRecord[]): { text: string; ids: string[] } {
  const shown = records.slice(-SHOWN).reverse();
  if (!shown.length) return { text: "No feedback yet. After an answer: /train good, /train bad WHY, /train better THE REPLY YOU WANTED.", ids: [] };
  const lines = shown.map((r, i) => `${i + 1}. ${r.rating.padEnd(6)} ${r.time.slice(0, 10)} ${r.prompt.slice(0, 60).replace(/\s+/g, " ")}` +
    (r.note ? ` (${r.note.slice(0, 40)})` : ""));
  return { text: `${records.length} feedback records, newest first:\n${lines.join("\n")}\n/train forget N deletes one; /train forget all deletes them all.`, ids: shown.map((r) => r.id) };
}

/** Forget the review's copies of feedback records IDS: every event of an open proposal (proposed or revised, neither
 *  approved nor discarded) made from any of them is removed, so the review never shows a forgotten record again (its
 *  other records are reviewed again), and a decided proposal made from one keeps no copy of the record: its question,
 *  its examples (the first repeats the rated question, the turn before it and the rated reply) and the person's
 *  correction are emptied. Decided proposals themselves stay: they link the approved examples (synthetic.jsonl, which
 *  keeps its own) to where they came from. Returns how many open proposals were removed. */
export function forgetProposalsOf(ids: string[], file = PROPOSALS_FILE): number {
  const events = readFeedback(file) as any[];
  if (!events.length || !ids.length) return 0;
  const forgotten = new Set(ids);
  const open = new Map<string, boolean>();
  const fromIds = new Set<string>();
  for (const e of events) {
    const pid = String(e?.proposal ?? "");
    if (e?.event === "proposed" || e?.event === "revised") {
      open.set(pid, true);
      if (Array.isArray(e.feedback) && e.feedback.some((x: unknown) => forgotten.has(String(x)))) fromIds.add(pid);
    } else if ((e?.event === "approved" || e?.event === "discarded") && open.has(pid)) open.set(pid, false);
  }
  if (!fromIds.size) return 0;
  const drop = new Set([...fromIds].filter((pid) => open.get(pid)));
  const kept = events.filter((e) => !drop.has(String(e?.proposal ?? "")))
    .map((e) => (fromIds.has(String(e?.proposal ?? "")) && (e?.event === "proposed" || e?.event === "revised")
      ? { ...e, question: "", examples: [], ...("correction" in e ? { correction: "" } : {}) } : e));
  writeFileSync(file + ".tmp", kept.map((e) => JSON.stringify(e) + "\n").join(""));
  renameSync(file + ".tmp", file);
  return drop.size;
}

/** Delete the Nth record of the last list shown, and the review's copies of it (forgetProposalsOf); returns what was
 *  done. */
export function forgetFeedback(n: number, shownIds: string[], file = FEEDBACK_FILE, proposals = PROPOSALS_FILE): string {
  const id = shownIds[n - 1];
  if (!id) return shownIds.length ? `Give a number from 1 to ${shownIds.length}.` : "List them first: /train list";
  const all = readFeedback(file);
  const kept = all.filter((r) => r.id !== id);
  if (kept.length === all.length) return `${id} is already gone.`;
  writeFileSync(file + ".tmp", kept.map((r) => JSON.stringify(r) + "\n").join(""));
  renameSync(file + ".tmp", file);
  return forgetProposalsOf([id], proposals) ? `Deleted ${id}, and the review's open proposal made from it.` : `Deleted ${id}.`;
}

/** The number of records in a JSON-lines file (0 when it is missing). */
export function countRecords(file: string): number {
  return readFeedback(file).length;
}

/**
 * Delete every feedback record, and what /train synthesize made: its proposals and the examples approved in it, which
 * every later dataset would otherwise reuse, so no later adapter is trained on them. Rules (/pref), datasets already
 * built, trained adapters and deployments stay (they have their own commands). Returns what was deleted.
 */
export function forgetAllFeedback(feedback = FEEDBACK_FILE, proposals = PROPOSALS_FILE, synthetic = SYNTHETIC_FILE): string {
  const records = countRecords(feedback);
  const examples = countRecords(synthetic);
  const reviewed = countRecords(proposals);
  for (const file of [feedback, proposals, synthetic]) rmSync(file, { force: true });
  if (!records && !examples && !reviewed) return "There was no feedback to forget.";
  return `Deleted ${records} feedback records, the review made from them and ${examples} approved examples.`;
}

export const FROM_FEEDBACK = "feedback";                            // /train forget synthetic feedback

/** Where each proposal's examples came from, by proposal id (proposals.jsonl's proposed events): a rule's id, or
 *  FROM_FEEDBACK. */
export function proposalSources(proposals = PROPOSALS_FILE): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readFeedback(proposals) as any[]) {
    if (e?.event === "proposed" && e.proposal) out.set(String(e.proposal), e.source === "rule" && e.rule_id ? String(e.rule_id) : FROM_FEEDBACK);
  }
  return out;
}

/** The rule id a /train forget synthetic argument names: "rule-3" or "3"; "" when it names none. */
export function ruleIdOf(arg: string): string {
  const m = /^(?:rule-)?(\d+)$/i.exec(arg.trim());
  return m ? `rule-${m[1]}` : "";
}

/** The approved examples /train forget synthetic TARGET deletes, as a test of a synthetic.jsonl row: every row
 *  ("all"), those written from feedback ("feedback") or those of the rule TARGET; a string says why it names none. */
export function syntheticRowsFor(target: string, proposals = PROPOSALS_FILE): ((row: any) => boolean) | string {
  const t = target.toLowerCase();
  if (t === FORGET_ALL) return () => true;
  const want = t === FROM_FEEDBACK ? FROM_FEEDBACK : ruleIdOf(target);
  if (!want) return `There is no ${target}: /train forget synthetic lists where the examples came from.`;
  const sources = proposalSources(proposals);
  return (row) => (sources.get(String(row?.proposal ?? "")) ?? FROM_FEEDBACK) === want;
}

/** Delete the feedback records IDS and the review's copies of them (forgetProposalsOf). Returns how many records were
 *  deleted. The examples approved from them stay (forgetSyntheticData). */
export function forgetUserData(ids: string[], feedback = FEEDBACK_FILE, proposals = PROPOSALS_FILE): number {
  const forgotten = new Set(ids);
  const all = readFeedback(feedback);
  const kept = all.filter((r) => !forgotten.has(r.id));
  if (kept.length === all.length) return 0;
  writeFileSync(feedback + ".tmp", kept.map((r) => JSON.stringify(r) + "\n").join(""));
  renameSync(feedback + ".tmp", feedback);
  forgetProposalsOf(ids, proposals);
  return all.length - kept.length;
}

/** Delete the approved examples MATCHES selects from synthetic.jsonl. Returns how many were deleted. The proposals stay
 *  approved, so their feedback is not reviewed again. */
export function forgetSyntheticData(matches: (row: any) => boolean, synthetic = SYNTHETIC_FILE): number {
  const all = readFeedback(synthetic) as any[];
  const kept = all.filter((row) => !matches(row));
  if (kept.length === all.length) return 0;
  writeFileSync(synthetic + ".tmp", kept.map((row) => JSON.stringify(row) + "\n").join(""));
  renameSync(synthetic + ".tmp", synthetic);
  return all.length - kept.length;
}

/** What /train forget user|synthetic alone shows: how to use it, and how much there is of that kind (the examples
 *  by where they came from). */
export function forgetKindList(kind: "user" | "synthetic", feedback = FEEDBACK_FILE, proposals = PROPOSALS_FILE, synthetic = SYNTHETIC_FILE): string {
  if (kind === "user") {
    return `/train forget user all deletes your ${countRecords(feedback)} feedback records (what you rated and wrote); ` +
      "the examples written from them stay (/train forget synthetic).";
  }
  const sources = proposalSources(proposals);
  const counts = new Map<string, number>();
  for (const row of readFeedback(synthetic) as any[]) {
    const from = sources.get(String(row?.proposal ?? "")) ?? FROM_FEEDBACK;
    counts.set(from, (counts.get(from) ?? 0) + 1);
  }
  const total = [...counts.values()].reduce((x, y) => x + y, 0);
  const lines = [...counts].sort(([x], [y]) => x.localeCompare(y, undefined, { numeric: true }))
    .map(([from, n]) => `  ${from.padEnd(9)}${n} examples`);
  return [`/train forget synthetic all|feedback|RULE deletes the examples COS wrote and you approved: all ${total}, those ` +
    "written from your feedback, or those of one rule.", ...(lines.length ? ["They came from:", ...lines] : [])].join("\n");
}

/** The /train subcommands in the order the person uses them: [name, usage, what it does]. */
export const SUBCOMMANDS: Array<[string, string, string]> = [
  ["good", "good [WHY]", "the last answer was good"],
  ["bad", "bad WHY", "the last answer was not, and why"],
  ["better", "better EXAMPLE", "the reply you wanted instead"],
  ["synthesize", "synthesize [N] [FEEDBACK...|all|select]", "N new examples (3) of your feedback, to review"],
  ["run", "run", "train an adapter on your feedback and examples"],
  ["status", "status", "the run's progress, and your feedback"],
  ["cancel", "cancel", "stop the run and remove what it made"],
  ["deploy", "deploy", "use the newest adapter, asking first if it did not pass"],
  ["undo", "undo", "take the newest deployment back out"],
  ["list", "list", "your newest feedback"],
  ["forget", "forget N|all", "delete the Nth listed record or all; user|synthetic: one kind"],
];
const USAGE_WIDTH = 35;                                              // the usage column of /train's list
const NOT_PASSED: Record<string, string> = { failed: "failed its evaluation", "not evaluated": "was not evaluated" };

/** A deployable run (cos-train run deployable): its id, job and the evaluation's verdict. */
export type Deployable = { id: string; job: string; verdict: string };
/** What /train deploy can deploy: the run, and whether its evaluation gate is overridden. */
export type DeployPick = { label: string; run: string; force: boolean };

/** /train deploy's choice, from cos-train's deployable runs (newest first) and Options' policy for an adapter that
 *  did not pass (training.deployUnpassed): null when there is none it may deploy; no question when the newest passed,
 *  or did not and the policy allows it; with block, the newest that passed; else (ask) a question whose options are
 *  the newest deployed anyway, the newest that passed (when one did) and cancel (a pick with no run). */
export function deployChoice(runs: Deployable[], policy = "ask"): { question: string; picks: DeployPick[] } | null {
  if (!runs.length) return null;
  const [newest] = runs;
  if (newest.verdict === "passed") return { question: "", picks: [{ label: "", run: newest.id, force: false }] };
  const passed = runs.find((r) => r.verdict === "passed");
  if (policy === "allow") return { question: "", picks: [{ label: "", run: newest.id, force: true }] };
  if (policy === "block") return passed ? { question: "", picks: [{ label: "", run: passed.id, force: false }] } : null;
  const why = NOT_PASSED[newest.verdict] ?? "did not pass its evaluation";
  return {
    question: `The newest adapter, from ${newest.id}, ${why}: it may answer worse than the assistant it replaces. ` +
      "/train undo takes a deployment back out. Deploy which?",
    picks: [
      { label: `${newest.id}: deploy it anyway`, run: newest.id, force: true },
      ...(passed ? [{ label: `${passed.id}: the newest adapter that passed its evaluation`, run: passed.id, force: false }] : []),
      { label: "Cancel", run: "", force: false },
    ],
  };
}
/** The review's choices for each proposal. */
export const CHOICES = { approve: "Keep them", correct: "Correct it", skip: "Skip for now", discard: "Discard", stop: "Stop reviewing" };
export const RUN_STAGES = new Set(["starting", "dataset", "train", "eval"]);   // a run that is still going
export const POLL_MS = 15_000;                                       // how often the status line follows a run
const QUICK_MS = 30_000;                                             // a cos-train command that answers at once
const REVIEW_MS = 300_000;                                           // the model writing an understanding, before its examples
const EXAMPLE_MS = 300_000;                                          // the model writing and fitting one example
export const DEFAULT_COUNT = 3;                                      // examples /train synthesize asks for (ct/synth.py DEFAULT_COUNT)
export const MAX_COUNT = 20;                                         // the most it asks for at once (ct/synth.py MAX_COUNT)
export const SELECT = "select";                                      // /train synthesize N select: pick the feedback from a menu
export const EVERY_GROUP = "all";                                    // /train synthesize N all: every piece of feedback in turn
const FEEDBACK_ID = /^fb-\d+$/;                                      // a feedback record's id
const SERVER_MS = 300_000;                                           // one model server start or switch (ct/server.py qwen)
const CANCEL_MS = 60_000 + SERVER_MS + 60_000;                       // cos-train cancel: a minute for the run, then the server put back
const DEPLOY_MS = SERVER_MS + 60_000;                                // a deployment or undo switches the model server
const RUNS_DIR = join(TRAIN_HOME, "runs");
const JOBS_DIR = join(TRAIN_HOME, "jobs");
const WORKER_MODULE = "ct.cli";                                      // what a run's worker runs (ct/pipeline.py WORKER_MODULE)

/** What /train synthesize asks for: how many examples (the first word, when it is a number), and of what: "" for the
 *  feedback not yet read, all, select, or the feedback records named (ids). A record is named by its number in /train
 *  list (1 is the newest: records gives that list) or by its id (fb-3). A string says why the words are not understood. */
export function synthesizeArgs(rest: string, records: FeedbackRecord[] = []): { count: number; of: string; ids: string[] } | string {
  const words = rest.split(/\s+/).filter(Boolean);
  let count = Number(getSetting("training.synthCount") ?? DEFAULT_COUNT);            // Options › Training & evaluation
  if (words.length && /^\d+$/.test(words[0])) count = Number(words.shift());
  const usageLine = `usage: /train synthesize [N] [FEEDBACK...|all|select], N from 1 to ${MAX_COUNT} (${DEFAULT_COUNT} when left out), ` +
    "FEEDBACK a number from /train list or an id such as fb-3";
  if (count < 1 || count > MAX_COUNT) return usageLine;
  const w = (words[0] ?? "").toLowerCase();
  if (!w || ((w === EVERY_GROUP || w === SELECT) && words.length === 1)) return { count, of: w, ids: [] };
  const listed = listFeedback(records).ids;
  const ids: string[] = [];
  for (const word of words.map((x) => x.toLowerCase())) {
    if (FEEDBACK_ID.test(word)) { ids.push(word); continue; }
    if (!/^\d+$/.test(word)) return usageLine;
    const id = listed[Number(word) - 1];
    if (!id) return `There is no feedback ${word} in /train list (it shows the ${listed.length} newest).`;
    ids.push(id);
  }
  return { count, of: "", ids: [...new Set(ids)] };
}

/** The time the review waits for cos-train to write count examples. */
export const reviewTimeout = (count: number): number => REVIEW_MS + count * EXAMPLE_MS;

/** What /train alone shows: every subcommand with what it does. */
export function usage(): string {
  return ["/train SUBCOMMAND, in the order you use them:",
    ...SUBCOMMANDS.map(([, u, what]) => `  ${u.padEnd(USAGE_WIDTH)}${what}`)].join("\n");
}

/** The subcommands that start with what is typed, for Pi's completion menu (null once the subcommand is typed). */
export function completions(prefix: string): Array<{ value: string; label: string; description: string }> | null {
  const typed = prefix.trimStart();
  if (/\s/.test(typed)) return null;
  return SUBCOMMANDS.filter(([name]) => name.startsWith(typed.toLowerCase()))
    .map(([name, u, what]) => ({ value: name, label: name, description: `${u}: ${what}` }));
}

/** The newest run's state (cos-train's runs/run-N/run.json), or null when there is none or it cannot be read. */
export function latestRun(dir = RUNS_DIR): any | null {
  let ids: number[] = [];
  try { ids = readdirSync(dir).map((n) => /^run-(\d+)$/.exec(n)?.[1]).filter(Boolean).map(Number); } catch { return null; }
  if (!ids.length) return null;
  try { return JSON.parse(readFileSync(join(dir, `run-${Math.max(...ids)}`, "run.json"), "utf8")); } catch { return null; }
}

/** False when a run's worker is known to be gone (cos-train's pipeline.alive): its pid file names no process, or, where
 *  /proc shows it, a process that is not this run's worker (a pid reused after a restart). A run without a pid file
 *  yet is just starting. */
export function workerAlive(run: any, dir = RUNS_DIR): boolean {
  let text: string;
  try { text = readFileSync(join(dir, String(run?.id ?? ""), "pid"), "utf8"); } catch { return true; }
  const pid = Number(text.trim()) || 0;
  if (pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { return (e as NodeJS.ErrnoException)?.code === "EPERM"; }
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return argv.includes(WORKER_MODULE) && argv.includes(String(run.id));
  } catch { return true; }                                           // no /proc: the process exists, trust it
}

/** The status line for a run that is going: its stage, and the training step while it trains. */
export function runLine(run: any, jobsDir = JOBS_DIR): string {
  let step = "";
  const job = run?.artifacts?.job;
  if (run?.stage === "train" && job) {
    try {
      const p = JSON.parse(readFileSync(join(jobsDir, job, "progress.json"), "utf8"));
      if (p.max_steps) step = ` ${p.step}/${p.max_steps}`;
    } catch { /* no step logged yet */ }
  }
  return `train: ${run.stage}${step}`;
}

/** Asks the person about a page (text, question, choices) and returns the choice, or undefined when they stopped. */
export type AskPage = (ctx: any, page: { text: string; question: string; options: string[] }) => Promise<string | undefined>;

/** The Runs and deployments page's id and words. */
export const RUNS_PAGE = "training.runs";
export const RUNS_WORDS = {
  title: "Runs and deployments", none: "no run yet",
  status: "The newest run", statusHelp: "Enter: its progress, and your feedback (/train status)",
  run: "Start a run", runHelp: "Build the training data, train an adapter and evaluate it, in the background (/train run)",
  cancel: "Cancel the run", cancelHelp: "Stop the run that is going and remove what it made (/train cancel)",
  deploy: "Deploy the newest adapter", deployHelp: "Make it your assistant; one that did not pass follows Options' policy (/train deploy)",
  undo: "Undo the newest deployment", undoHelp: "The assistant it replaced comes back (/train undo)",
  list: "Your feedback", listHelp: "The newest feedback entries (/train list)",
};

/**
 * The Runs and deployments page: the newest run, and rows for /train's run, cancel, deploy, undo and list.
 * @param _ctx the context Options was opened in
 * @param act runs a /train subcommand in that context (its dialogs ask as /train's do)
 * @param runs where the runs are
 */
export function runsPage(_ctx: any, act: (sub: string) => Promise<void>, runs = RUNS_DIR): Page {
  const row = (id: string, label: string, help: string, value = ""): Row => ({ id: `train:${id}`, label, value, help, run: () => act(id) });
  return {
    id: RUNS_PAGE,
    title: RUNS_WORDS.title,
    rows: () => {
      const r = latestRun(runs);
      const going = !!r && RUN_STAGES.has(r.stage);
      return [
        row("status", RUNS_WORDS.status, RUNS_WORDS.statusHelp, r ? `${r.id} · ${r.stage}${r.outcome ? " · " + String(r.outcome).slice(0, 60) : ""}` : RUNS_WORDS.none),
        ...(going ? [row("cancel", RUNS_WORDS.cancel, RUNS_WORDS.cancelHelp)] : [row("run", RUNS_WORDS.run, RUNS_WORDS.runHelp)]),
        row("deploy", RUNS_WORDS.deploy, RUNS_WORDS.deployHelp),
        row("undo", RUNS_WORDS.undo, RUNS_WORDS.undoHelp),
        row("list", RUNS_WORDS.list, RUNS_WORDS.listHelp),
      ];
    },
  };
}

/** Register /train and the exchange tracking with Pi. pager (pager.ts askInPager, from index.ts) asks the review's
 *  questions in Pi's terminal UI, where a proposal longer than the screen scrolls above its choices; without it, or
 *  outside the terminal UI, the review asks with Pi's select dialog. */
export function wire(pi: any, pager?: AskPage): void {
  let last = freshExchange();
  let current = freshExchange();
  let runFailed = false;
  let shownIds: string[] = [];
  let uiCtx: any = null;                                            // the newest context with a UI: the run's notices go through it
  let watcher: ReturnType<typeof setInterval> | null = null;
  let watched = "";                                                 // the run the status line follows
  const seen = (ctx: any) => { if (ctx?.ui) uiCtx = ctx; };
  // a captured context goes stale after /new; a notice is then dropped, never thrown
  const report = (text: string, kind: "info" | "warning") => { try { uiCtx?.ui.notify(text, kind); } catch { /* stale */ } };
  const showStatus = (text: string | undefined) => { try { uiCtx?.ui.setStatus?.("training", text); } catch { /* stale */ } };
  const exec: Exec = async (cmd: string, args: string[], timeout: number, signal?: AbortSignal) => {
    try {
      const r = await pi.exec(cmd, args, { timeout, ...(signal ? { signal } : {}) });
      return { code: r.code ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
    } catch (e) {
      if (signal?.aborted) return { code: 130, out: "", err: `${cmd}: aborted` };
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
  /** Run cos-train for the text a person reads (no --json): its output, or why it failed. */
  const cosTrainText = async (args: string[], timeout: number): Promise<{ ok: boolean; text: string }> => {
    if (!existsSync(COS_TRAIN)) return { ok: false, text: "cos-train is not installed: run install.sh" };
    const r = await exec(COS_TRAIN, ["--in-cos", ...args], timeout);
    const text = (r.code === 0 ? r.out : [r.out, r.err].filter(Boolean).join("\n")).trim();
    return { ok: r.code === 0, text: text || `cos-train exited ${r.code}` };
  };
  // the status line follows the newest run while it goes, and its outcome is shown once when it ends; a run whose
  // worker is gone (the computer restarted) is named once, and no longer followed
  const follow = () => {
    const run = latestRun();
    if (run && RUN_STAGES.has(run.stage) && workerAlive(run)) {
      watched = run.id;
      showStatus(runLine(run));
      return;
    }
    if (run && RUN_STAGES.has(run.stage)) {
      watched = "";
      showStatus(`train: ${run.id}'s process is gone (/train cancel cleans up)`);
      if (watcher) { clearInterval(watcher); watcher = null; }
      return;
    }
    if (run && run.id === watched && run.outcome) report(`${run.id}: ${run.outcome}`, run.stage === "failed" ? "warning" : "info");
    watched = "";
    showStatus(undefined);
    if (watcher) { clearInterval(watcher); watcher = null; }
  };
  const watch = () => {
    follow();
    if (!watched || watcher) return;
    watcher = setInterval(follow, POLL_MS);
    watcher.unref?.();
  };

  pi.on("session_start", async (_event: unknown, ctx: any) => {
    seen(ctx);
    last = freshExchange(); current = freshExchange(); shownIds = []; runFailed = false;
    if (ctx?.hasUI) watch();                                         // a run started earlier, even in another conversation
  });

  // the mode and packs of each prompt, kept in its record
  pi.events?.on(MODE_EVENT, (data: unknown) => {
    const d = (data ?? {}) as { mode?: string; packs?: string[] };
    current.mode = d.mode ?? ""; current.packs = d.packs ?? [];
  });

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    seen(ctx);
    if (event.messageType === "user") {
      current = { ...freshExchange(event.prompt ?? ""), mode: current.mode, packs: current.packs, context: contextOf(last) };
      runFailed = false;
    }
    return undefined;
  });
  pi.on("tool_result", async (event: any) => {
    current.tools.push(event.toolName);
    if (SEARCH_TOOLS.has(event.toolName) && !searchFailed(event)) current.searched = true;
    return undefined;
  });
  pi.on("message_end", async (event: any) => {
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
  pi.on("agent_before_settle", async (event: any) => {
    const outcome = (event as { outcome?: string }).outcome;
    if (outcome && outcome !== "completed") runFailed = true;
    return undefined;
  });
  pi.on("agent_settled", async (event: any) => {
    if ((event as { aborted?: boolean }).aborted || runFailed || !current.prompt || !current.reply) return;
    last = { ...current, complete: true };
  });

  /** /train good, bad and better: record the rating of the last answer and say what comes next. */
  const rate = async (rating: "good" | "bad" | "better", text: string, ctx: any) => {
    const r = makeRecord(rating, text, last, {
      model: ctx.model?.id ?? "", session: ctx.sessionManager?.getSessionFile?.() ?? "", now: new Date(), existing: readFeedback(),
      taken: proposalFeedbackIds(),
    });
    if (typeof r === "string") { ctx.ui.notify(r, "warning"); return; }
    appendFeedback(r);
    const next = rating === "bad"
      ? (r.note ? "Show what you wanted with /train better EXAMPLE; /train synthesize writes examples from your words."
        : "Saying why helps: /train bad WHY.")
      : rating === "better" ? "Your reply over COS's. /train synthesize writes more examples like it; /train run when you are done rating." : "/train run when you are done rating.";
    ctx.ui.notify(`Noted (${r.id}, ${rating}). ${next}`, "info");
  };

  /** One of the review's questions: in the pager in Pi's terminal UI, otherwise (RPC, or no pager) in a select
   *  dialog with the text above the question. */
  const ask: AskPage = (ctx, page) => pager && ctx.mode === "tui"
    ? pager(ctx, page)
    : ctx.ui.select(`${page.text}\n\n${page.question}`, page.options);

  /** The review of count new examples: of the feedback not yet read, each proposal shown until the person approves,
   *  skips or discards it (a correction rewrites it), finished when nothing is left; of the feedback records ids, the
   *  one proposal cos-train has for them (an open one, else a new one), finished once it is decided or skipped. Not finished when
   *  they stopped or cos-train failed; shown counts the proposals shown. An unreadable proposal (the model could not
   *  write what it understood) or one with no example has nothing to approve: it offers the other choices. A
   *  correction rewrites as many examples as the proposal asked for, which an open one may have set at another N. */
  const review = async (slot: string, ctx: any, count: number, ids: string[] = []): Promise<{ finished: boolean; shown: number }> => {
    const skipped: string[] = [];
    let shown = 0;
    const stopped = () => ({ finished: false, shown });
    const writing = `train: writing ${count} example${count === 1 ? "" : "s"}${ids.length ? ` of ${ids.join(", ")}` : ""}`;
    for (;;) {
      if (ids.length && shown) return { finished: true, shown };
      showStatus(writing);
      const r = await cosTrain(["review", "next", "--slot", slot, "--count", String(count), ...(ids.length ? ["--feedback", ...ids] : []),
        ...(skipped.length ? ["--skip", ...skipped] : [])], reviewTimeout(count));
      showStatus(undefined);
      if (r.error) { ctx.ui.notify(`The review stopped: ${r.error}`, "warning"); return stopped(); }
      if (!r.proposal) return { finished: true, shown };
      let p = r.proposal, text = r.text;
      shown += 1;
      for (;;) {
        const nothing = p.unreadable || !(p.examples?.length);          // approved, its feedback would never be read again
        const choice = nothing
          ? await ask(ctx, { text, question: "What should COS do with it?", options: Object.values(CHOICES).filter((c) => c !== CHOICES.approve) })
          : await ask(ctx, { text, question: "Keep these examples?", options: Object.values(CHOICES) });
        if (choice === CHOICES.approve) {
          const a = await cosTrain(["review", "approve", p.id], QUICK_MS);
          if (a.error) { ctx.ui.notify(`Not approved: ${a.error}`, "warning"); return stopped(); }
          ctx.ui.notify(`${p.id} approved: ${a.examples} examples kept for the next /train run.`, "info");
          break;
        }
        if (choice === CHOICES.correct) {
          const correction = (await ctx.ui.editor("What did COS get wrong? It writes the examples again.", ""))?.trim();
          if (!correction) continue;
          showStatus(`train: writing it again`);
          const v = await cosTrain(["review", "revise", p.id, "--correction", correction], reviewTimeout(Number(p.count) || count));
          showStatus(undefined);
          if (v.error) { ctx.ui.notify(`Not rewritten: ${v.error}`, "warning"); continue; }
          p = v.proposal; text = v.text;
          continue;
        }
        if (choice === CHOICES.skip) { skipped.push(p.id); break; }
        if (choice === CHOICES.discard) {
          const d = await cosTrain(["review", "discard", p.id], QUICK_MS);
          if (d.error) { ctx.ui.notify(`Not discarded: ${d.error}`, "warning"); return stopped(); }
          break;
        }
        return stopped();                                           // stop reviewing, or the dialog was closed
      }
    }
  };

  /** Every group of feedback with the person's words (cos-train review groups), or { error }. */
  const feedbackGroups = async (): Promise<Array<{ feedback: string[]; question: string; proposals: number }> | { error: string }> => {
    const r = await cosTrain(["review", "groups"], QUICK_MS);
    if (!Array.isArray(r)) return { error: r.error ?? "no feedback list" };
    return r.map((g: any) => ({ feedback: (g?.feedback ?? []).map(String), question: String(g?.question ?? ""), proposals: Number(g?.proposals) || 0 }));
  };

  /** /train synthesize [N] [FEEDBACK...|all|select]: the model writes N new examples and the person reviews them
   *  (review); nothing is trained: /train run trains on them. With nothing named, of the feedback not yet read; with
   *  records named, of those; all: of every piece of feedback with the person's words in turn; select: of the one
   *  picked from a menu. */
  const synthesize = async (rest: string, ctx: any) => {
    if (!ctx.hasUI) { ctx.ui.notify("/train synthesize asks you to review what COS wrote: run it in cos.", "warning"); return; }
    const args = synthesizeArgs(rest, readFeedback());
    if (typeof args === "string") { ctx.ui.notify(args, "warning"); return; }
    const slot = profileOf(ctx.model?.id ?? "");
    if (!slot) { ctx.ui.notify("Pick one of COS's assistants first (/model): its model writes the examples.", "warning"); return; }
    const going = latestRun();
    if (going && RUN_STAGES.has(going.stage)) { ctx.ui.notify(`${going.id} is still going: /train status, or /train cancel.`, "warning"); return; }
    const stoppedNote = () => ctx.ui.notify("Stopped. /train synthesize carries on where you left off.", "info");
    const done = () => ctx.ui.notify("Done: the examples you approved are kept. /train run trains on them.", "info");
    if (args.ids.length) {
      const r = await review(slot, ctx, args.count, args.ids);
      if (r.finished) done(); else stoppedNote();
      return;
    }
    if (!args.of) {
      const r = await review(slot, ctx, args.count);
      if (!r.finished) { stoppedNote(); return; }
      if (r.shown) { done(); return; }
      ctx.ui.notify("Nothing new to synthesize from: every piece of feedback with your words has its examples. " +
        "Name feedback to write more of it: /train synthesize N FEEDBACK (a number from /train list, or an id such as fb-3), " +
        "/train synthesize N all, or /train synthesize N select. No feedback yet? Rate an answer first " +
        "(/train better THE REPLY YOU WANTED, or /train bad WHY).", "info");
      return;
    }
    const groups = await feedbackGroups();
    if ("error" in groups) { ctx.ui.notify(`No feedback list: ${groups.error}`, "warning"); return; }
    if (!groups.length) {
      ctx.ui.notify("No feedback with your words yet: rate an answer first (/train better THE REPLY YOU WANTED, or /train bad WHY).", "info");
      return;
    }
    let picked = groups;
    if (args.of === SELECT) {
      const options = groups.map((g) => `${g.feedback.join(" ")}  ${g.question.slice(0, 60).replace(/\s+/g, " ")}` +
        (g.proposals ? `  (${g.proposals} written)` : ""));
      const choice = await ctx.ui.select(`Write ${args.count} examples of which feedback?`, options);
      if (!choice) { ctx.ui.notify("Nothing written.", "info"); return; }
      picked = [groups[options.indexOf(choice)]];
    }
    for (const g of picked) {
      const r = await review(slot, ctx, args.count, g.feedback);
      if (!r.finished) { stoppedNote(); return; }
    }
    done();
  };

  /** /train forget user all, or forget synthetic all|feedback|RULE: what there is of that kind, or delete it after a
   *  confirm. */
  const forgetKind = async (kind: "user" | "synthetic", target: string, ctx: any) => {
    const run = latestRun();
    if (run && RUN_STAGES.has(run.stage)) { ctx.ui.notify(`${run.id} is training on your feedback: /train cancel it first.`, "warning"); return; }
    if (!target) { ctx.ui.notify(forgetKindList(kind), "info"); return; }
    const all = target.toLowerCase() === FORGET_ALL;
    if (kind === "user") {
      if (!all) { ctx.ui.notify("usage: /train forget user all (/train forget N deletes one record)", "warning"); return; }
      const ids = readFeedback().map((r) => r.id);
      if (!ids.length) { ctx.ui.notify("There are no feedback records to forget.", "info"); return; }
      if (!ctx.hasUI) { ctx.ui.notify("/train forget asks you first: run it in cos.", "warning"); return; }
      if (!(await ctx.ui.confirm("COS training", `Delete all ${ids.length} feedback records? The review keeps no copy of them. ` +
        "The examples written from them stay (/train forget synthetic)."))) {
        ctx.ui.notify("Nothing deleted.", "info"); return;
      }
      shownIds = [];
      ctx.ui.notify(`Deleted ${forgetUserData(ids)} feedback records.`, "info"); return;
    }
    const matches = syntheticRowsFor(target);
    if (typeof matches === "string") { ctx.ui.notify(matches, "warning"); return; }
    const count = (readFeedback(SYNTHETIC_FILE) as any[]).filter(matches).length;
    const which = all ? "all of them" : target.toLowerCase() === FROM_FEEDBACK ? "those written from your feedback" : `those of ${ruleIdOf(target)}`;
    if (!count) { ctx.ui.notify(all ? "There are no examples to forget." : `There are no examples to forget (${which}).`, "info"); return; }
    if (!ctx.hasUI) { ctx.ui.notify("/train forget asks you first: run it in cos.", "warning"); return; }
    if (!(await ctx.ui.confirm("COS training", `Delete ${count} examples COS wrote (${which})? ` +
      "No later adapter is trained on them. Your feedback and the rules stay."))) {
      ctx.ui.notify("Nothing deleted.", "info"); return;
    }
    ctx.ui.notify(`Deleted ${forgetSyntheticData(matches)} examples.`, "info");
  };

  /** /train run: what the run will do, and the run itself once the person agrees. */
  const startRun = async (ctx: any) => {
    if (!ctx.hasUI) { ctx.ui.notify("/train run asks you first: run it in cos.", "warning"); return; }
    const slot = profileOf(ctx.model?.id ?? "");
    if (!slot) { ctx.ui.notify("Pick one of COS's assistants first (/model): the run trains the one you use.", "warning"); return; }
    const going = latestRun();
    if (going && RUN_STAGES.has(going.stage)) { ctx.ui.notify(`${going.id} is still going: /train status, or /train cancel.`, "warning"); return; }
    const plan = await cosTrain(["run", "plan", "--slot", slot], QUICK_MS);
    if (plan.error) { ctx.ui.notify(`No run: ${plan.error}`, "warning"); return; }
    if (!plan.will_train) { ctx.ui.notify(plan.text, "info"); return; }
    if (!(await ctx.ui.confirm("COS training", `${plan.text} Start?`))) { ctx.ui.notify("Nothing started.", "info"); return; }
    const r = await cosTrain(["run", "start", "--slot", slot, "--yes"], QUICK_MS);
    if (r.error) { ctx.ui.notify(`Not started: ${r.error}`, "warning"); return; }
    ctx.ui.notify(`${r.id} started. /train status shows its progress; /train cancel stops it.`, "info");
    watch();
  };

  const trainCommand = {
    description: "Teach COS how you want answers: /train good|bad|better, synthesize, then run (/train alone lists everything)",
    getArgumentCompletions: (prefix: string) => completions(prefix),
    handler: async (args: string, ctx: any) => {
      seen(ctx);
      const line = args.trim();
      const sub = (line.split(/\s+/)[0] ?? "").toLowerCase();
      const rest = line.slice(sub.length).trim();
      if (!sub) { ctx.ui.notify(usage(), "info"); return; }
      if (sub === "good" || sub === "bad" || sub === "better") { await rate(sub, rest, ctx); return; }
      if (sub === "synthesize") { await synthesize(rest, ctx); return; }
      if (sub === "run") { await startRun(ctx); return; }
      if (sub === "status") {
        const r = await cosTrainText(["run", "status"], QUICK_MS);
        ctx.ui.notify(r.text, r.ok ? "info" : "warning"); return;
      }
      if (sub === "cancel") {
        const run = latestRun();
        if (!run || !RUN_STAGES.has(run.stage)) { ctx.ui.notify("No run is going.", "info"); return; }
        if (ctx.hasUI && !(await ctx.ui.confirm("COS training", `Stop ${run.id} and remove what it made? Your approved examples are kept.`))) return;
        showStatus("train: cancelling");
        const r = await cosTrain(["cancel"], CANCEL_MS);
        watched = "";
        follow();
        ctx.ui.notify(r.error ? `Not cancelled: ${r.error}` : `${r.id}: ${r.outcome}`, r.error ? "warning" : "info"); return;
      }
      if (sub === "deploy" || sub === "undo") {                    // both switch the model server a run uses
        const run = latestRun();
        if (run && RUN_STAGES.has(run.stage)) { ctx.ui.notify(`${run.id} is still going: /train status, or /train cancel.`, "warning"); return; }
      }
      if (sub === "deploy") {
        if (!ctx.hasUI) { ctx.ui.notify("/train deploy asks you first: run it in cos.", "warning"); return; }
        const runs = await cosTrain(["run", "deployable"], QUICK_MS);
        if (!Array.isArray(runs)) { ctx.ui.notify(`Not deployed: ${runs.error}`, "warning"); return; }
        const policy = String(getSetting("training.deployUnpassed") ?? "ask");
        const choice = deployChoice(runs, policy);
        if (!choice) {
          ctx.ui.notify(runs.length ? "No adapter passed its evaluation, and Options blocks deploying one that did not (Training & evaluation)."
            : "No run has a trained adapter to deploy: /train run trains one.", "warning");
          return;
        }
        let pick = choice.picks[0];
        if (choice.question) {
          const label = await ctx.ui.select(choice.question, choice.picks.map((p) => p.label));
          pick = choice.picks.find((p) => p.label === label) ?? { label: "", run: "", force: false };
          if (!pick.run) return;
        }
        const name = await ctx.ui.input("Name the tuned assistant: it becomes your default (lower-case letters, digits, dashes; empty: the run's id)", "");
        if (name === undefined) return;
        const r = await cosTrain(["run", "deploy", "--run", pick.run, ...(pick.force ? ["--force"] : []),
          ...(name.trim() ? ["--name", name.trim()] : []), "--yes"], DEPLOY_MS);
        ctx.ui.notify(r.error ? `Not deployed: ${r.error}` : `Deployed: ${r.name}${r.forced ? ", without a passed evaluation" : ""}. ` +
          "/train undo takes it back out.", r.error ? "warning" : "info"); return;
      }
      if (sub === "undo") {
        if (!ctx.hasUI || !(await ctx.ui.confirm("COS training", "Undo the newest deployment? The assistant it replaced comes back."))) return;
        const r = await cosTrain(["rollback", "--yes"], DEPLOY_MS);
        ctx.ui.notify(r.error ? `Not undone: ${r.error}` : `Rolled back: ${r.name}.`, r.error ? "warning" : "info"); return;
      }
      if (sub === "list") {
        const l = listFeedback(readFeedback());
        shownIds = l.ids;
        ctx.ui.notify(l.text, "info"); return;
      }
      const kind = /^(user|synthetic)(?:\s+(.*))?$/i.exec(rest);
      if (sub === "forget" && kind) { await forgetKind(kind[1].toLowerCase() as "user" | "synthetic", (kind[2] ?? "").trim(), ctx); return; }
      if (sub === "forget" && rest.toLowerCase() === FORGET_ALL) {
        const run = latestRun();
        if (run && RUN_STAGES.has(run.stage)) { ctx.ui.notify(`${run.id} is training on your feedback: /train cancel it first.`, "warning"); return; }
        const records = countRecords(FEEDBACK_FILE);
        const examples = countRecords(SYNTHETIC_FILE);
        if (!records && !examples && !countRecords(PROPOSALS_FILE)) { ctx.ui.notify("There is no feedback to forget.", "info"); return; }
        if (!ctx.hasUI) { ctx.ui.notify("/train forget all asks you first: run it in cos.", "warning"); return; }
        if (!(await ctx.ui.confirm("COS training", `Delete all ${records} feedback records and the ${examples} examples you approved? ` +
          "No later adapter is trained on them. Rules (/pref) stay, and so do datasets already built, trained adapters and deployments."))) {
          ctx.ui.notify("Nothing deleted.", "info"); return;
        }
        shownIds = [];
        ctx.ui.notify(forgetAllFeedback(), "info"); return;
      }
      if (sub === "forget") {
        if (!/^\d+$/.test(rest)) { ctx.ui.notify("usage: /train forget N (a number from /train list), /train forget all, /train forget user all, or /train forget synthetic all|feedback|RULE", "warning"); return; }
        const run = latestRun();
        if (run && RUN_STAGES.has(run.stage)) { ctx.ui.notify(`${run.id} is training on your feedback: /train cancel it first.`, "warning"); return; }
        const result = forgetFeedback(Number(rest), shownIds);
        ctx.ui.notify(result, "info");
        if (result.startsWith("Deleted ")) shownIds = [];
        return;
      }
      ctx.ui.notify(`There is no /train ${sub}.\n${usage()}`, "warning");
    },
  };
  pi.registerCommand("train", trainCommand);

  // Options › Training & evaluation › Runs and deployments: the same actions as /train's, from rows
  pi.on("session_start", () => {
    pi.events?.emit?.(PAGE_EVENT, { id: RUNS_PAGE, page: (ctx: any) => runsPage(ctx, (sub) => trainCommand.handler(sub, ctx)),
      value: () => { const r = latestRun(); return r ? `${r.id} ${r.stage}` : RUNS_WORDS.none; } });
  });
}

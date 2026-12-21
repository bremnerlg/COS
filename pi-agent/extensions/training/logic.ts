/**
 * training logic: the feedback commands, the rules note and the train mode's tools, and wire(), which registers them
 * with Pi. index.ts only adds the tools' typebox schemas, so all of this is tested with a fake Pi, a temporary folder,
 * a fake exec and a fake confirmation dialog.
 *
 * Feedback records go to feedback.jsonl in the training folder (~/.local/share/cos/training, or COS_TRAIN_HOME). Only
 * the person's words and COS's final reply are kept: attachments from the panel and tool output never are (a tool
 * result can hold text from the person's folders or books). Everything else (rules, datasets, jobs, deployment) is
 * cos-train's, which the tools run with --json.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const TRAIN_HOME = process.env.COS_TRAIN_HOME || join(homedir(), ".local/share/cos/training");
export const FEEDBACK_FILE = join(TRAIN_HOME, "feedback.jsonl");
export const COS_TRAIN = join(homedir(), ".local/bin/cos-train");
export const NOTE_TYPE = "training-rules";
const MODE_EVENT = "cos:mode";                                      // the cartridges extension's mode for each prompt
export const SHOWN = 10;                                             // records /feedback lists
const MAX_TEXT = 8000;                                               // characters kept of a prompt or reply
const NO_RULES_NOTE = "No training rules are active now. Ignore any earlier training-rules note in this conversation.";
const SUPERSEDED_NOTE = "The rules below replace any earlier training-rules note in this conversation. Ignore that earlier note.\n";

/** The last exchange: what the person asked and what COS answered, with the context a record keeps. */
export type Exchange = {
  prompt: string; reply: string; tools: string[]; searched: boolean; mode: string; packs: string[]; complete: boolean;
};
/** One feedback record (see cartridges/train/ct/feedback.py). */
export type FeedbackRecord = {
  v: 1; id: string; time: string; rating: "good" | "bad" | "better"; note: string; correction: string; prompt: string;
  reply: string; model: string; profile: string; mode: string; packs: string[]; session: string; tools: string[];
  searched: boolean;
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
  ({ prompt, reply: "", tools: [], searched: false, mode: "", packs: [], complete: false });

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

/** The record for the last exchange, or why there is none to rate. */
export function makeRecord(
  rating: FeedbackRecord["rating"], text: string, ex: Exchange,
  meta: { model: string; session: string; now: Date; existing: FeedbackRecord[] },
): FeedbackRecord | string {
  if (!ex.complete || !ex.prompt || !ex.reply) return "There is no finished answer to rate yet: ask something first.";
  if (rating === "better" && !text.trim()) return "usage: /better THE REPLY YOU WANTED";
  const n = Math.max(0, ...meta.existing.map((r) => Number(String(r.id).replace(/^fb-/, "")) || 0)) + 1;
  return {
    v: 1, id: `fb-${n}`, time: meta.now.toISOString(), rating,
    note: rating === "better" ? "" : text.trim().slice(0, 1000), correction: rating === "better" ? text.trim().slice(0, MAX_TEXT) : "",
    prompt: stripAttachments(ex.prompt).slice(0, MAX_TEXT), reply: ex.reply.slice(0, MAX_TEXT),
    model: meta.model, profile: profileOf(meta.model), mode: ex.mode, packs: ex.packs, session: sessionKey(meta.session),
    tools: [...new Set(ex.tools)], searched: ex.searched,
  };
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

/** The hidden note of the active rules (plus a rule under test: COS_TRAIN_TRY), from cos-train; "" when none. */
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
  { name: "feedback_summary", timeout: 30_000, description: "Summarise the person's feedback: counts by rating, assistant and mode, what /bad said, and how many records a dataset could use.",
    args: () => ["feedback", "summary"] },
  { name: "rule_list", timeout: 30_000, description: "List the rules: proposed, active or retired, and whether each passed its test.",
    args: () => ["rules", "list"] },
  { name: "rule_propose", timeout: 30_000, description: "Propose a rule (one sentence COS should follow). Optional check: must / must_not regexes the answers must (not) match; without one the model judges answers against the rule. Optional prompts to test it on.",
    args: (p) => ["rules", "propose", ...(p.must ? ["--must", p.must] : []), ...(p.must_not ? ["--must-not", p.must_not] : []),
      ...(p.prompts ?? []).flatMap((x: string) => ["--prompt", x]), "--source", "train", "--", p.text] },
  { name: "rule_test", timeout: 3_600_000, description: "Test a proposed rule: COS answers the test prompts with it, each answer is checked, then the quick eval set must not get worse. Takes minutes.",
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
  { name: "deploy", timeout: 300_000, description: "Deploy a trained job as a tuned assistant in the model picker (asks the person).",
    ask: (p) => `Deploy ${p.id} as "${p.name}" and make it the default assistant? cos-train rollback undoes it.`,
    args: (p) => ["deploy", p.id, "--name", p.name, "--yes"] },
  { name: "rollback", timeout: 300_000, description: "Undo the newest deployment (asks the person).",
    ask: () => "Undo the newest deployment? The assistant it replaced comes back.",
    args: () => ["rollback", "--yes"] },
];

const TRAIN_TOOLS = TOOLS.map((t) => t.name);

/** Run one tool: ask the person when it must (refused without a user interface), then cos-train --json. */
export async function runTool(spec: ToolSpec, params: Record<string, any>, deps: {
  exec: Exec; hasUI: boolean; confirm: (title: string, message: string) => Promise<boolean>; bin?: string;
  signal?: AbortSignal;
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
  const r = await deps.exec(bin, ["--json", ...spec.args(params)], spec.timeout, deps.signal);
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
  let note = "";
  let noteSent = false;
  let sentNote: string | null = null;                               // the last training-rules content added to this conversation
  let shownIds: string[] = [];
  const exec: Exec = async (cmd: string, args: string[], timeout: number, signal?: AbortSignal) => {
    try {
      const r = await pi.exec(cmd, args, { timeout, ...(signal ? { signal } : {}) });
      return { code: r.code ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
    } catch (e) {
      if (signal?.aborted) return { code: 130, out: "", err: `${cmd}: aborted` };
      return { code: 127, out: "", err: `${cmd} failed to run: ${e instanceof Error ? e.message : String(e)}` };
    }
  };
  const refreshNote = async () => {
    const next = await rulesNote(exec);
    if (next !== note) { note = next; noteSent = false; }
  };

  pi.on("session_start", async () => {
    last = freshExchange(); current = freshExchange(); shownIds = []; runFailed = false; noteSent = false; sentNote = null;
    trainToolsApplied = null;
    await refreshNote();
  });
  pi.on("session_compact", async () => { noteSent = false; });       // the summary may have dropped the note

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

  pi.on("before_agent_start", async (event) => {
    if (process.env.COS_TRAIN_DUMP_PROMPT) {
      try { writeFileSync(process.env.COS_TRAIN_DUMP_PROMPT, event.systemPrompt); } catch { /* best-effort */ }
    }
    if (event.messageType !== "user") return undefined;
    current = { ...freshExchange(event.prompt ?? ""), mode: current.mode, packs: current.packs };
    runFailed = false;
    if (noteSent || (!note && sentNote === null)) return undefined;
    const content = note
      ? (sentNote !== null && sentNote !== note ? SUPERSEDED_NOTE + note : note)
      : NO_RULES_NOTE;
    noteSent = true;
    sentNote = note;
    return { message: { customType: NOTE_TYPE, content, display: false } };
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

  const record = (rating: "good" | "bad" | "better") => async (args: string, ctx: any) => {
    const r = makeRecord(rating, args, last, {
      model: ctx.model?.id ?? "", session: ctx.sessionManager?.getSessionFile?.() ?? "", now: new Date(), existing: readFeedback(),
    });
    if (typeof r === "string") { ctx.ui.notify(r, "warning"); return; }
    appendFeedback(r);
    ctx.ui.notify(`Noted (${r.id}, ${rating}). /feedback lists them; /train turns them into rules or training.`, "info");
  };
  pi.registerCommand("good", { description: "The last answer was good (usage: /good [what was good])", handler: record("good") });
  pi.registerCommand("bad", { description: "The last answer was not good (usage: /bad [why])", handler: record("bad") });
  pi.registerCommand("better", { description: "The reply you wanted instead of the last one (usage: /better REPLY)", handler: record("better") });

  pi.registerCommand("pref", {
    description: "A rule for every answer, e.g. /pref Give units with every number (tested in /train before it is used)",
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
      const now = ctx.hasUI && await ctx.ui.confirm("COS rule", `Use "${text}" from now on, untested? (No: keep it proposed; /train test ${id} tests it first.)`);
      if (now) {
        const activated = await exec(COS_TRAIN, ["rules", "activate", id, "--force"], 30_000);
        if (activated.code !== 0) {
          const why = [activated.out, activated.err].filter(Boolean).join("\n").trim().slice(0, 300) || "no response";
          ctx.ui.notify(`The rule was not activated: ${why}`, "warning"); return;
        }
        await refreshNote();
        ctx.ui.notify(`${id} is active from your next question.`, "info");
      } else {
        ctx.ui.notify(`${id} proposed. Test it with: /train test ${id}`, "info");
      }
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
        if (spec.name === "rule_activate" && !/^(?:FAILED|DECLINED|REFUSED|ABORTED)/.test(text)) await refreshNote();
        return { content: [{ type: "text" as const, text }], details: {} };
      },
    });
}

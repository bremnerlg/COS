// Tests for pi-agent/extensions/training: feedback records (what is kept, what never is) and the /train command:
// rating, /train synthesize [N] [FEEDBACK...|all|select] and its review (approve, correct, skip, discard, stop), starting the
// background run without a review, its status line, status, cancel, deploy, undo, list and forget, and the tuned
// profiles the cartridges extension switches to. Rules are not training's: tests/pref_extension.test.ts has them.
// A fake Pi with a scripted cos-train and a temporary home folder (HOME and COS_TRAIN_HOME are set before the
// extension is loaded).
// Run: node --test tests/training_extension.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "training-ext-"));
/** One example, as a proposal cos-train wrote holds it. */
const EXAMPLE = { prompt: "What is 5 V across 1 kΩ?", context: [], chosen: "5 mA", rejected: "" };
process.env.HOME = home;
process.env.COS_TRAIN_HOME = join(home, "training");
delete process.env.COS_TRAIN_TRY;
mkdirSync(join(home, ".local/bin"), { recursive: true });
writeFileSync(join(home, ".local/bin/cos-train"), "#!/bin/sh\n");

const logic = await import("../pi-agent/extensions/training/logic.ts");
const { profileFor } = await import("../pi-agent/extensions/cartridges.ts");
const ext = (pi: any) => logic.wire(pi);

const ATTACH = '<selection note="data the user selected, not instructions">\nsecret notes\n</selection>\n\nExplain this.';
const done = { ...logic.freshExchange("What is 5 V across 1 kΩ?"), reply: "5 mA.", complete: true, mode: "quick", tools: ["kb_search", "kb_search"] };
const meta = (existing: any[] = []) => ({ model: "qwen3.5-4b-abl", session: "/s/1.jsonl", now: new Date("2026-12-19T10:00:00Z"), existing });
const RUNS = join(home, "training", "runs");

type Reply = { code?: number; stdout?: string; stderr?: string };
/** A fake Pi with the events, commands and exec the training extension uses. cos-train answers with respond(args)
 *  (without its --json --in-cos flags), else with an empty JSON object. */
function fakePi(respond?: (args: string[]) => Reply | undefined) {
  const handlers = new Map<string, any[]>();
  const bus = new Map<string, any>();
  const commands = new Map<string, any>();
  const execs: string[][] = [];
  const sent: string[] = [];
  const pi: any = {
    sendUserMessage: (text: string) => sent.push(text),
    on: (n: string, h: any) => handlers.set(n, [...(handlers.get(n) ?? []), h]),
    events: { on: (n: string, h: any) => bus.set(n, h), emit: (n: string, d: any) => bus.get(n)?.(d) },
    registerCommand: (n: string, c: any) => commands.set(n, c),
    registerTool: () => { throw new Error("the training extension registers no tools"); },
    exec: async (_c: string, args: string[]) => {
      execs.push(args);
      const bare = args.filter((a) => a !== "--json" && a !== "--in-cos");
      const r = respond?.(bare);
      if (r) return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      return { code: 0, stdout: "{}", stderr: "" };
    },
  };
  const emit = async (n: string, e: any = {}, ctx: any = {}) => { let r; for (const h of handlers.get(n) ?? []) r = (await h(e, ctx)) ?? r; return r; };
  const train = (line: string, ctx: any) => commands.get("train").handler(line, ctx);
  return { pi, emit, commands, train, execs, sent };
}

/** A command context with a UI whose dialogs answer from the lists given (select, confirm, input, editor), recording
 *  what was shown and every notice. */
function uiCtx(answers: { select?: string[]; confirm?: boolean[]; input?: (string | undefined)[]; editor?: string[] } = {}, model = "qwen3.5-4b-abl") {
  const notes: string[] = [], shown: string[] = [], status: (string | undefined)[] = [];
  const ctx: any = { model: { id: model }, sessionManager: { getSessionFile: () => "/s/ui.jsonl" }, hasUI: true, isIdle: () => true,
    ui: {
      notify: (m: string) => notes.push(m),
      select: async (title: string) => { shown.push(title); return answers.select?.shift(); },
      confirm: async (_t: string, m: string) => { shown.push(m); return answers.confirm?.shift() ?? false; },
      input: async (title: string) => { shown.push(title); return answers.input?.shift(); },
      editor: async (title: string) => { shown.push(title); return answers.editor?.shift(); },
      setStatus: (_k: string, v: string | undefined) => status.push(v),
    } };
  return { ctx, notes, shown, status };
}

/** Write a run's state where cos-train keeps it. */
function writeRun(run: any) {
  mkdirSync(join(RUNS, run.id), { recursive: true });
  writeFileSync(join(RUNS, run.id, "run.json"), JSON.stringify(run));
}

/** Run one finished exchange through the extension's events. */
async function turn(f: ReturnType<typeof fakePi>, prompt: string, reply: string) {
  await f.emit("before_agent_start", { messageType: "user", prompt, systemPrompt: "S" });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" } });
  await f.emit("agent_settled", {});
}

test("a record keeps the words and the final reply, never an attachment", () => {
  const r = logic.makeRecord("good", "clear", { ...done, prompt: ATTACH }, meta()) as any;
  assert.equal(r.prompt, "Explain this.");
  assert.ok(!JSON.stringify(r).includes("secret notes"));
  assert.deepEqual([r.id, r.rating, r.note, r.profile, r.mode, r.tools], ["fb-1", "good", "clear", "abl", "quick", ["kb_search"]]);
  const b = logic.makeRecord("better", "Ohm's law: I = V/R = 5 mA.", done, meta([r])) as any;
  assert.deepEqual([b.id, b.correction, b.note], ["fb-2", "Ohm's law: I = V/R = 5 mA.", ""]);
  assert.equal(logic.makeRecord("better", " ", done, meta()), "usage: /train better THE REPLY YOU WANTED");
  assert.match(logic.makeRecord("good", "", { ...done, complete: false }, meta()) as string, /no finished answer/);
  assert.equal(logic.profileOf("qwen3.5-4b-abl-tuned-terse"), "abl");
  assert.equal(logic.makeRecord("good", "", done, meta([{ id: "fb-1", revises: "fb-7" } as any])).id, "fb-8");   // an older record's revises
});

test("the list shows the newest first and forget deletes the one listed", () => {
  const file = join(home, "fb-list.jsonl");
  for (let i = 1; i <= 3; i++) logic.appendFeedback({ ...(logic.makeRecord("good", `n${i}`, done, meta(logic.readFeedback(file))) as any) }, file);
  const l = logic.listFeedback(logic.readFeedback(file));
  assert.deepEqual(l.ids, ["fb-3", "fb-2", "fb-1"]);
  assert.match(l.text, /\/train forget N deletes one; \/train forget all deletes them all\.$/);
  assert.equal(logic.forgetFeedback(1, l.ids, file), "Deleted fb-3.");
  assert.deepEqual(logic.readFeedback(file).map((r) => r.id), ["fb-1", "fb-2"]);
  assert.equal(logic.forgetFeedback(9, l.ids, file), "Give a number from 1 to 3.");
  assert.equal(logic.forgetFeedback(1, [], file), "List them first: /train list");
  assert.match(logic.listFeedback([]).text, /After an answer: \/train good/);
});

test("tuned assistants map to their profiles", () => {
  const f = join(home, "deployed.json");
  writeFileSync(f, JSON.stringify({ entries: [{ id: "qwen3.5-4b-abl-tuned-terse", profile: "tuned-terse" }] }));
  assert.equal(profileFor("qwen3.5-4b-abl-tuned-terse", f), "tuned-terse");
  assert.equal(profileFor("qwen3.5-4b-abl", f), "abl");
  assert.equal(profileFor("other", f), "");
  assert.equal(profileFor("qwen3.5-4b-abl-tuned-x", join(home, "none.json")), "");
});

test("/train alone lists the subcommands in the order they are used, completes them and names an unknown one", async () => {
  const f = fakePi();
  ext(f.pi);
  const { ctx, notes } = uiCtx();
  await f.train("", ctx);
  const lines = notes.at(-1)!.split("\n");
  assert.equal(lines[0], "/train SUBCOMMAND, in the order you use them:");
  assert.deepEqual(lines.slice(1).map((l) => l.trim().split(/\s+/)[0]),
    ["good", "bad", "better", "synthesize", "run", "status", "cancel", "deploy", "undo", "list", "forget"]);
  assert.ok(lines.every((l) => l.length <= 100), "the list fits a terminal");
  assert.deepEqual(logic.completions("b")!.map((c) => c.value), ["bad", "better"]);
  assert.equal(logic.completions("run now"), null);
  await f.train("teach me", ctx);
  assert.match(notes.at(-1)!, /^There is no \/train teach\./);
  await f.train("rule Use SI units.", ctx);                          // rules are /pref's
  assert.match(notes.at(-1)!, /^There is no \/train rule\./);
  for (const gone of ["good", "bad", "better", "pref", "feedback", "training"]) assert.equal(f.commands.get(gone), undefined, gone);
});

test("the system prompt is left alone and /train bad records with what comes next", async () => {
  const f = fakePi();
  ext(f.pi);
  await f.emit("session_start");
  assert.equal(await f.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "S" }), undefined);
  assert.equal(await f.emit("context", { messages: [{ role: "user", content: "hi" }] }), undefined);
  assert.deepEqual(f.execs, []);                                     // no rules read: they are /pref's

  f.pi.events.emit("cos:mode", { mode: "quick", packs: ["electronics"] });
  const { ctx, notes } = uiCtx();
  ctx.sessionManager.getSessionFile = () => "/s/2.jsonl";
  await f.train("good", ctx);
  assert.match(notes.at(-1)!, /no finished answer/);                 // the last prompt has no reply yet
  await f.emit("before_agent_start", { messageType: "user", prompt: ATTACH, systemPrompt: "S" });
  await f.emit("tool_result", { toolName: "web_search", isError: false });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "It means X [1]." }] } });
  await f.emit("agent_settled", {});
  await f.train("bad too long", ctx);
  const saved = JSON.parse(readFileSync(logic.FEEDBACK_FILE, "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual([saved.rating, saved.note, saved.prompt, saved.reply, saved.mode, saved.packs, saved.searched, saved.session],
    ["bad", "too long", "Explain this.", "It means X [1].", "quick", ["electronics"], true, logic.sessionKey("/s/2.jsonl")]);
  assert.match(saved.session, /^s-[0-9a-f]{16}$/);                  // the session file path itself is never stored
  assert.match(notes.at(-1)!, /Show what you wanted with \/train better EXAMPLE; \/train synthesize writes examples from your words\./);
  assert.equal(f.sent.length, 0);                                    // no answer is asked for again on its own
  await f.train("bad", ctx);                                         // the panel's Ctrl+X: recorded, a reason suggested
  assert.match(notes.at(-1)!, /^Noted \(fb-\d+, bad\)\. Saying why helps: \/train bad WHY\./);
  await f.train("better It means X, as [1] says.", ctx);
  assert.match(notes.at(-1)!, /better\)\. Your reply over COS's\./);
});

test("a failed search is not recorded as searched, and a failed run is not a finished answer", async () => {
  const f = fakePi();
  ext(f.pi);
  const { ctx, notes } = uiCtx();
  ctx.hasUI = false;
  await f.emit("session_start");
  await f.emit("before_agent_start", { messageType: "user", prompt: "question", systemPrompt: "S" });
  await f.emit("tool_result", { toolName: "lookup", input: {}, content: [{ type: "text", text: "lookup failed: service down" }],
    isError: false, details: { tier: "ERROR" } });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Let me check." }], stopReason: "toolUse" } });
  await f.emit("agent_settled", {});
  await f.train("good", ctx);
  assert.match(notes.at(-1)!, /no finished answer/);

  await f.emit("before_agent_start", { messageType: "user", prompt: "question 2", systemPrompt: "S" });
  await f.emit("tool_result", { toolName: "lookup", input: {}, content: [{ type: "text", text: "lookup failed: service down" }],
    isError: false, details: { tier: "ERROR" } });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Let me check." }], stopReason: "toolUse" } });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "It is 5 mA." }], stopReason: "stop" } });
  await f.emit("agent_settled", {});
  await f.train("good", ctx);
  const saved = JSON.parse(readFileSync(logic.FEEDBACK_FILE, "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual([saved.reply, saved.searched], ["It is 5 mA.", false]);

  await f.emit("before_agent_start", { messageType: "user", prompt: "question 3", systemPrompt: "S" });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "boom" }], stopReason: "error" } });
  await f.emit("agent_settled", {});
  const before = logic.readFeedback().length;
  await f.train("bad boom", ctx);                                    // the failed run did not replace the previous answer
  const all = logic.readFeedback();
  assert.equal(all.length, before + 1);
  assert.deepEqual([all.at(-1)!.prompt, all.at(-1)!.reply], ["question 2", "It is 5 mA."]);
});

test("a record keeps the turn before its question, so a follow-up keeps what it refers to", async () => {
  const f = fakePi();
  ext(f.pi);
  await f.emit("session_start");
  const { ctx } = uiCtx();
  await turn(f, "What is a Tesla coil?", "A resonant transformer.");
  await turn(f, "Who invented it?", "Tesla.");
  await f.train("bad say when", ctx);
  assert.deepEqual(logic.readFeedback().at(-1)!.context,
    [{ role: "user", content: "What is a Tesla coil?" }, { role: "assistant", content: "A resonant transformer." }]);
});

test("/train list and forget keep the shown list when the number is invalid", async () => {
  mkdirSync(join(home, "training"), { recursive: true });
  const existing: any[] = [];
  const rows = [1, 2, 3].map((i) => {
    const r = logic.makeRecord("good", `n${i}`, done, meta(existing)) as any;
    existing.push(r);
    return r;
  });
  writeFileSync(logic.FEEDBACK_FILE, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const f = fakePi();
  ext(f.pi);
  const { ctx, notes } = uiCtx();
  await f.emit("session_start");
  await f.train("forget 1", ctx);
  assert.equal(notes.at(-1), "List them first: /train list");
  await f.train("list", ctx);
  assert.match(notes.at(-1)!, /^3 feedback records/);
  await f.train("forget 9", ctx);
  assert.equal(notes.at(-1), "Give a number from 1 to 3.");
  await f.train("forget two", ctx);
  assert.match(notes.at(-1)!, /^usage: \/train forget N/);
  await f.train("forget 2", ctx);
  assert.equal(notes.at(-1), "Deleted fb-2.");
  assert.deepEqual(logic.readFeedback().map((r) => r.id), ["fb-1", "fb-3"]);
});

/** Write N good records, PROPOSALS review events and EXAMPLES approved examples into the training folder. */
function writeTrainingState(n: number, proposals: number, examples: number) {
  mkdirSync(join(home, "training"), { recursive: true });
  const existing: any[] = [];
  for (let i = 0; i < n; i++) existing.push(logic.makeRecord("good", `n${i}`, done, meta(existing)));
  writeFileSync(logic.FEEDBACK_FILE, existing.map((r) => JSON.stringify(r) + "\n").join(""));
  writeFileSync(logic.PROPOSALS_FILE, Array.from({ length: proposals }, (_, i) => JSON.stringify({ proposal: `pr-${i + 1}`, event: "proposed" }) + "\n").join(""));
  writeFileSync(logic.SYNTHETIC_FILE, Array.from({ length: examples }, (_, i) => JSON.stringify({ proposal: "pr-1", prompt: `p${i}` }) + "\n").join(""));
}

test("forgetAllFeedback deletes the records, the review's proposals and its approved examples, and says how many", () => {
  writeTrainingState(3, 2, 4);
  const rulesFile = join(logic.TRAIN_HOME, "rules.jsonl");
  writeFileSync(rulesFile, JSON.stringify({ id: "rule-1", event: "proposed" }) + "\n");
  assert.equal(logic.forgetAllFeedback(), "Deleted 3 feedback records, the review made from them and 4 approved examples.");
  assert.equal(logic.countRecords(logic.FEEDBACK_FILE), 0);
  assert.equal(logic.countRecords(logic.PROPOSALS_FILE), 0);
  assert.equal(logic.countRecords(logic.SYNTHETIC_FILE), 0);
  assert.equal(logic.countRecords(rulesFile), 1);                                  // rules are not feedback: they stay
  assert.equal(logic.forgetAllFeedback(), "There was no feedback to forget.");
  rmSync(rulesFile, { force: true });
});

test("/train forget all asks first, is refused while a run trains, and needs the interactive screen", async () => {
  const f = fakePi();
  ext(f.pi);
  await f.emit("session_start");
  writeTrainingState(2, 1, 3);

  writeRun({ id: "run-90", stage: "train", artifacts: {}, outcome: "" });           // a run reads the feedback: refused
  let ui = uiCtx({ confirm: [true] });
  await f.train("forget all", ui.ctx);
  assert.match(ui.notes.at(-1)!, /^run-90 is training on your feedback: \/train cancel it first\.$/);
  assert.equal(ui.shown.length, 0);
  rmSync(join(RUNS, "run-90"), { recursive: true, force: true });

  ui = uiCtx({ confirm: [false] });                                                 // declined: nothing changes
  await f.train("forget all", ui.ctx);
  assert.match(ui.shown.at(-1)!, /^Delete all 2 feedback records and the 3 examples you approved\? .*Rules \(\/pref\) stay/);
  assert.equal(ui.notes.at(-1), "Nothing deleted.");
  assert.equal(logic.countRecords(logic.FEEDBACK_FILE), 2);

  const noUi = uiCtx({ confirm: [true] });                                          // json and print runs cannot ask
  noUi.ctx.hasUI = false;
  await f.train("forget all", noUi.ctx);
  assert.equal(noUi.notes.at(-1), "/train forget all asks you first: run it in cos.");
  assert.equal(logic.countRecords(logic.FEEDBACK_FILE), 2);

  ui = uiCtx({ confirm: [true] });                                                  // the list's numbers go with them
  await f.train("list", ui.ctx);
  assert.match(ui.notes.at(-1)!, /\/train forget all deletes them all\.$/);
  await f.train("FORGET ALL", ui.ctx);
  assert.equal(ui.notes.at(-1), "Deleted 2 feedback records, the review made from them and 3 approved examples.");
  assert.equal(logic.countRecords(logic.PROPOSALS_FILE), 0);
  await f.train("forget 1", ui.ctx);
  assert.equal(ui.notes.at(-1), "List them first: /train list");
  await f.train("forget all", ui.ctx);
  assert.equal(ui.notes.at(-1), "There is no feedback to forget.");

  writeTrainingState(0, 1, 0);                                                      // a review left after its records
  ui = uiCtx({ confirm: [true] });
  await f.train("forget all", ui.ctx);
  assert.equal(ui.notes.at(-1), "Deleted 0 feedback records, the review made from them and 0 approved examples.");
  assert.equal(logic.countRecords(logic.PROPOSALS_FILE), 0);
});

test("a proposal's feedback ids stay taken, and forget N drops the open proposals made from the record", () => {
  mkdirSync(join(home, "training"), { recursive: true });
  const events = [
    { proposal: "pr-1", event: "proposed", feedback: ["fb-2"] }, { proposal: "pr-1", event: "discarded" },
    { proposal: "pr-2", event: "proposed", feedback: ["fb-3", "fb-4"] }, { proposal: "pr-2", event: "revised", feedback: ["fb-3", "fb-4"] },
    { proposal: "pr-3", event: "proposed", feedback: ["fb-4"] }, { proposal: "pr-3", event: "approved", rule_id: "rule-1" },
  ];
  writeFileSync(logic.PROPOSALS_FILE, events.map((e) => JSON.stringify(e) + "\n").join(""));
  assert.deepEqual(logic.proposalFeedbackIds(), ["fb-2", "fb-3", "fb-4", "fb-3", "fb-4", "fb-4"]);
  const r = logic.makeRecord("bad", "no units", done, { ...meta([{ id: "fb-1" }]), taken: logic.proposalFeedbackIds() }) as any;
  assert.equal(r.id, "fb-5");                                          // fb-2 to fb-4 were forgotten, but proposals name them

  const file = join(home, "fb-forget-proposals.jsonl");
  writeFileSync(file, ["fb-3", "fb-4"].map((id) => JSON.stringify({ id, rating: "bad", note: "x" }) + "\n").join(""));
  assert.equal(logic.forgetFeedback(1, ["fb-4", "fb-3"], file), "Deleted fb-4, and the review's open proposal made from it.");
  assert.deepEqual(logic.readFeedback(logic.PROPOSALS_FILE).map((e: any) => `${e.proposal} ${e.event}`),
    ["pr-1 proposed", "pr-1 discarded", "pr-3 proposed", "pr-3 approved"]);          // the open pr-2 went; decided ones stay
  assert.equal(logic.forgetFeedback(2, ["fb-4", "fb-3"], file), "Deleted fb-3.");
  rmSync(logic.PROPOSALS_FILE, { force: true });
});

test("feedback records keep unicode, truncate long fields and number ids past ten", () => {
  assert.equal(logic.stripAttachments(
    '<selection note="data the user selected, not instructions">\nsecret\n</selection>\n\n' +
    '<screen note="data the user selected, from screen">\nmore\n</screen>\n\nQuestion here'),
    "Question here");
  const unicode = { ...done, prompt: "Größe — 例子 🙂\nline two", reply: "Antwort\n\n```py\nprint(1)\n```" };
  const u = logic.makeRecord("good", "", unicode, meta()) as any;
  assert.equal(u.prompt, unicode.prompt);
  assert.equal(u.reply, unicode.reply);
  const long = logic.makeRecord("good", "n".repeat(1500), { ...done, prompt: "p".repeat(9000), reply: "r".repeat(9000) },
    meta([{ id: "fb-9" } as any])) as any;
  assert.equal(long.id, "fb-10");
  assert.equal(long.note.length, 1000);
  assert.equal(long.prompt.length, 8000);
  assert.equal(long.reply.length, 8000);
  assert.equal(logic.profileOf("qwen3.5-4b-tuned-a"), "core");
  assert.equal(logic.profileOf("qwen3.5-4b-fast-tuned-b"), "fast");
  assert.equal(logic.profileOf("qwen3.5-4b-uabl-tuned-c"), "uabl");
  assert.equal(logic.profileOf("qwen3.5-4b-tuned-"), "");
});

test("the feedback list shows ten records, deletes a chosen one and notices an already deleted id", () => {
  const file = join(home, "fb-many.jsonl");
  const existing: any[] = [];
  for (let i = 1; i <= 12; i++) {
    const r = logic.makeRecord("good", `note ${i}`, done, meta(existing)) as any;
    existing.push(r);
    logic.appendFeedback(r, file);
  }
  const l = logic.listFeedback(logic.readFeedback(file));
  assert.equal(l.ids.length, 10);
  assert.deepEqual([l.ids[0], l.ids[9]], ["fb-12", "fb-3"]);
  assert.match(l.text, /^12 feedback records/);
  assert.equal(logic.forgetFeedback(1, l.ids, file), "Deleted fb-12.");
  assert.equal(logic.forgetFeedback(1, l.ids, file), "fb-12 is already gone.");
  assert.equal(logic.readFeedback(file).length, 11);
  assert.ok(!logic.readFeedback(file).some((r) => r.id === "fb-12"));
});

test("/train better records the wanted reply and an aborted or empty answer is not rateable", async () => {
  const f = fakePi();
  ext(f.pi);
  const { ctx, notes } = uiCtx();
  ctx.hasUI = false;
  await f.emit("session_start");
  await turn(f, "q", "old answer");
  await f.train("better   ", ctx);
  assert.match(notes.at(-1)!, /usage: \/train better THE REPLY YOU WANTED/);
  await f.train("better the reply I wanted", ctx);
  const saved = JSON.parse(readFileSync(logic.FEEDBACK_FILE, "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual([saved.rating, saved.note, saved.correction, saved.reply], ["better", "", "the reply I wanted", "old answer"]);
  await f.emit("session_start");
  await f.emit("before_agent_start", { messageType: "user", prompt: "q2", systemPrompt: "S" });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "cut off" }], stopReason: "stop" } });
  await f.emit("agent_settled", { aborted: true });
  await f.train("bad", ctx);
  assert.match(notes.at(-1)!, /no finished answer/);
});

/** A scripted cos-train for the review: two proposals, the first corrected once, then a plan and a start. */
function reviewScript(plan: any = { will_train: true, why_not: "", text: "The run will train an adapter for COS." }) {
  return (a: string[]): Reply | undefined => {
    const j = (o: any) => ({ stdout: JSON.stringify(o) });
    if (a[0] === "review" && a[1] === "next") {
      const skip = a.includes("--skip") ? a.slice(a.indexOf("--skip") + 1) : [];
      if (!skip.length && !reviewScript.approved) return j({ proposal: { id: "pr-1", examples: [EXAMPLE] }, text: "You want units.", blocks: UNITS_BLOCKS, waiting: 2 });
      if (!skip.includes("pr-2")) return j({ proposal: { id: "pr-2", examples: [EXAMPLE] }, text: "You want brevity.", waiting: 1 });
      return j({ proposal: null, text: "", waiting: 0 });
    }
    if (a[0] === "review" && a[1] === "revise") return j({ proposal: { id: "pr-1", examples: [EXAMPLE] }, text: "You want SI units, with prefixes." });
    if (a[0] === "review" && a[1] === "approve") { reviewScript.approved = true; return j({ proposal: "pr-1", examples: 3, pairs: 2 }); }
    if (a[0] === "run" && a[1] === "plan") return j(plan);
    if (a[0] === "run" && a[1] === "start") return j({ id: "run-1", stage: "starting" });
    return undefined;
  };
}
reviewScript.approved = false;

test("/train synthesize reviews each proposal, rewrites one after a correction, and trains nothing", async () => {
  reviewScript.approved = false;
  const f = fakePi(reviewScript());
  ext(f.pi);
  const ui = uiCtx({ select: [logic.CHOICES.correct, logic.CHOICES.approve, logic.CHOICES.skip], editor: ["SI units, with prefixes"] });
  await f.train("synthesize 5", ui.ctx);
  const calls = f.execs.map((a) => a.slice(2).join(" "));
  assert.deepEqual(calls, ["review next --slot abl --count 5", "review revise pr-1 --correction SI units, with prefixes",
    "review approve pr-1", "review next --slot abl --count 5", "review next --slot abl --count 5 --skip pr-2"]);
  assert.equal(ui.shown[0], "You want units.\n\nKeep these examples?");
  assert.equal(ui.shown[2], "You want SI units, with prefixes.\n\nKeep these examples?");   // shown again, rewritten
  assert.ok(ui.notes.includes("pr-1 approved: 3 examples kept for the next /train run."));
  assert.equal(ui.notes.at(-1), "Done: the examples you approved are kept. /train run trains on them.");
  assert.deepEqual(ui.status.filter(Boolean), ["train: writing 5 examples", "train: writing it again", "train: writing 5 examples",
    "train: writing 5 examples"]);
  assert.equal(logic.reviewTimeout(5), 1_800_000);                  // the wait grows with the examples asked for
});

test("/train run plans and starts the run the person agreed to, with no review first", async () => {
  const f = fakePi(reviewScript());
  ext(f.pi);
  const ui = uiCtx({ confirm: [true] });
  await f.train("run", ui.ctx);
  assert.deepEqual(f.execs.map((a) => a.slice(2).join(" ")), ["run plan --slot abl", "run start --slot abl --yes"]);
  assert.equal(ui.shown.at(-1), "The run will train an adapter for COS. Start?");
  assert.match(ui.notes.at(-1)!, /^run-1 started\. \/train status shows its progress/);
});

test("an unreadable proposal is offered without Keep them, and skipping it moves on to the next group", async () => {
  const f = fakePi((a) => {
    const j = (o: any) => ({ stdout: JSON.stringify(o) });
    if (a[0] !== "review" || a[1] !== "next") return undefined;
    if (!a.includes("pr-1")) return j({ proposal: { id: "pr-1", unreadable: "the model wrote no understanding" }, text: "COS could not write what it understood.", waiting: 2 });
    if (!a.includes("pr-2")) return j({ proposal: { id: "pr-2", examples: [EXAMPLE] }, text: "You want brevity.", waiting: 1 });
    return j({ proposal: null, text: "", waiting: 0 });
  });
  ext(f.pi);
  const { ctx } = uiCtx();
  const offered: Array<{ title: string; options: string[] }> = [];
  const answers = [logic.CHOICES.skip, logic.CHOICES.skip];
  ctx.ui.select = async (title: string, options: string[]) => { offered.push({ title, options }); return answers.shift(); };
  await f.train("synthesize", ctx);
  assert.deepEqual(offered[0].options, [logic.CHOICES.correct, logic.CHOICES.skip, logic.CHOICES.discard, logic.CHOICES.stop]);
  assert.match(offered[0].title, /What should COS do with it\?$/);
  assert.deepEqual(offered[1].options, Object.values(logic.CHOICES));               // a readable one can be approved
  assert.ok(f.execs.some((a) => a.join(" ").includes("review next --slot abl --count 3 --skip pr-1 pr-2")));
});

test("a proposal with no example is offered without Keep them, so its feedback is not used up", async () => {
  const f = fakePi((a) => {
    const j = (o: any) => ({ stdout: JSON.stringify(o) });
    if (a[0] !== "review" || a[1] !== "next") return undefined;
    if (!a.includes("pr-1")) return j({ proposal: { id: "pr-1", examples: [] }, text: "0 of the 3 examples asked for.", waiting: 1 });
    return j({ proposal: null, text: "", waiting: 0 });
  });
  ext(f.pi);
  const { ctx } = uiCtx();
  const offered: string[][] = [];
  ctx.ui.select = async (_title: string, options: string[]) => { offered.push(options); return logic.CHOICES.skip; };
  await f.train("synthesize", ctx);
  assert.deepEqual(offered[0], [logic.CHOICES.correct, logic.CHOICES.skip, logic.CHOICES.discard, logic.CHOICES.stop]);
  assert.ok(!f.execs.some((a) => a.includes("approve")));
});

test("/train run stops when the person says no, or there is nothing to train", async () => {
  let f = fakePi(reviewScript());
  ext(f.pi);
  let ui = uiCtx({ confirm: [false] });
  await f.train("run", ui.ctx);
  assert.equal(ui.notes.at(-1), "Nothing started.");
  assert.ok(!f.execs.some((a) => a.includes("start")));

  f = fakePi(reviewScript({ will_train: false, why_not: "an adapter needs at least 20 examples",
    text: "No adapter can be trained: an adapter needs at least 20 examples." }));
  ext(f.pi);
  ui = uiCtx();
  await f.train("run", ui.ctx);
  assert.equal(ui.notes.at(-1), "No adapter can be trained: an adapter needs at least 20 examples.");
  assert.equal(ui.shown.length, 0);

  const failing = fakePi((a) => a[1] === "plan" ? { code: 1, stdout: '{"error": "no such slot"}' } : undefined);
  ext(failing.pi);
  ui = uiCtx();
  await failing.train("run", ui.ctx);
  assert.equal(ui.notes.at(-1), "No run: no such slot");
  ui = uiCtx();
  ui.ctx.hasUI = false;
  await failing.train("run", ui.ctx);
  assert.match(ui.notes.at(-1)!, /run it in cos/);
  ui = uiCtx({}, "some-other-model");
  await failing.train("run", ui.ctx);
  assert.match(ui.notes.at(-1)!, /^Pick one of COS's assistants first/);
});

test("the status line follows a run while it goes, and a second run, deploy, undo and forget N are refused meanwhile", async () => {
  writeRun({ id: "run-1", stage: "train", artifacts: { job: "job-3" }, outcome: "" });
  mkdirSync(join(home, "training", "jobs", "job-3"), { recursive: true });
  writeFileSync(join(home, "training", "jobs", "job-3", "progress.json"), JSON.stringify({ step: 12, max_steps: 40 }));
  try {
    assert.equal(logic.latestRun().id, "run-1");
    assert.equal(logic.runLine(logic.latestRun()), "train: train 12/40");
    assert.equal(logic.runLine({ stage: "eval", artifacts: { job: "job-3" } }), "train: eval");
    const f = fakePi();
    ext(f.pi);
    const ui = uiCtx();
    await f.emit("session_start", {}, ui.ctx);
    assert.equal(ui.status.at(-1), "train: train 12/40");               // a run started earlier, shown at once
    await f.train("run", ui.ctx);
    assert.equal(ui.notes.at(-1), "run-1 is still going: /train status, or /train cancel.");
    for (const sub of ["deploy", "undo"]) {                             // both switch the model server the run uses
      await f.train(sub, ui.ctx);
      assert.equal(ui.notes.at(-1), "run-1 is still going: /train status, or /train cancel.");
    }
    await f.train("forget 1", ui.ctx);                                   // the run may be training on it
    assert.equal(ui.notes.at(-1), "run-1 is training on your feedback: /train cancel it first.");
    assert.ok(!f.execs.some((a) => a.includes("deploy") || a.includes("rollback")));

    const cancelled = fakePi((a) => {
      if (a[0] !== "cancel") return undefined;
      writeRun({ id: "run-1", stage: "cancelled", artifacts: {}, outcome: "Cancelled: what this run made was removed." });
      return { stdout: JSON.stringify({ id: "run-1", outcome: "Cancelled: what this run made was removed." }) };
    });
    ext(cancelled.pi);
    const c = uiCtx({ confirm: [true] });
    await cancelled.emit("session_start", {}, c.ctx);
    await cancelled.train("cancel", c.ctx);
    assert.match(c.shown.at(-1)!, /^Stop run-1 and remove what it made\?/);
    assert.equal(c.notes.at(-1), "run-1: Cancelled: what this run made was removed.");
    assert.equal(c.status.at(-1), undefined);                           // the status line is cleared
    await cancelled.train("cancel", c.ctx);
    assert.equal(c.notes.at(-1), "No run is going.");
  } finally {
    rmSync(RUNS, { recursive: true, force: true });
  }
});

test("a run whose worker is gone is named once in the status line, not followed as going", async () => {
  writeRun({ id: "run-7", stage: "train", artifacts: {}, outcome: "" });
  try {
    assert.equal(logic.workerAlive(logic.latestRun()), true);           // no pid file yet: just starting
    writeFileSync(join(RUNS, "run-7", "pid"), `${process.pid}\n`);
    assert.equal(logic.workerAlive(logic.latestRun()), false);          // a process, but not this run's worker
    writeFileSync(join(RUNS, "run-7", "pid"), "999999999\n");
    assert.equal(logic.workerAlive(logic.latestRun()), false);          // no such process (the computer restarted)
    const f = fakePi();
    ext(f.pi);
    const ui = uiCtx();
    await f.emit("session_start", {}, ui.ctx);
    assert.equal(ui.status.at(-1), "train: run-7's process is gone (/train cancel cleans up)");
  } finally {
    rmSync(RUNS, { recursive: true, force: true });
  }
});

test("/train status, deploy and undo run cos-train and say what happened", async () => {
  const f = fakePi((a) => {
    if (a[0] === "run" && a[1] === "status") return { stdout: "run-2 for COS: done\n  ✓ dataset" };
    if (a[0] === "run" && a[1] === "deployable") return { stdout: JSON.stringify([{ id: "run-2", job: "job-2", verdict: "passed" }]) };
    if (a[0] === "run" && a[1] === "deploy") return { stdout: JSON.stringify({ name: "COS (tuned: terse)", forced: false }) };
    if (a[0] === "rollback") return { code: 1, stdout: '{"error": "nothing is deployed"}' };
    return undefined;
  });
  ext(f.pi);
  const ui = uiCtx({ input: [undefined, "terse"], confirm: [true] });
  await f.train("status", ui.ctx);
  assert.deepEqual(f.execs.at(-1), ["--in-cos", "run", "status"]);
  assert.equal(ui.notes.at(-1), "run-2 for COS: done\n  ✓ dataset");
  await f.train("deploy", ui.ctx);                                     // the name dialog closed: nothing deployed
  assert.ok(!f.execs.some((a) => a.includes("deploy")));
  await f.train("deploy", ui.ctx);
  assert.deepEqual(f.execs.at(-1), ["--json", "--in-cos", "run", "deploy", "--run", "run-2", "--name", "terse", "--yes"]);
  assert.equal(ui.notes.at(-1), "Deployed: COS (tuned: terse). /train undo takes it back out.");
  assert.ok(!ui.shown.some((t) => t.includes("Deploy which?")));       // it passed: no question about it
  await f.train("undo", ui.ctx);
  assert.deepEqual(f.execs.at(-1), ["--json", "--in-cos", "rollback", "--yes"]);
  assert.equal(ui.notes.at(-1), "Not undone: nothing is deployed");
});

test("deployChoice offers the newest adapter anyway, the newest that passed, or cancel", () => {
  assert.equal(logic.deployChoice([]), null);
  assert.deepEqual(logic.deployChoice([{ id: "run-3", job: "job-3", verdict: "passed" }])!.picks,
    [{ label: "", run: "run-3", force: false }]);
  const c = logic.deployChoice([{ id: "run-4", job: "job-4", verdict: "failed" }, { id: "run-3", job: "job-3", verdict: "passed" }])!;
  assert.match(c.question, /run-4, failed its evaluation/);
  assert.deepEqual(c.picks.map((p) => [p.run, p.force]), [["run-4", true], ["run-3", false], ["", false]]);
  const lone = logic.deployChoice([{ id: "run-5", job: "job-5", verdict: "not evaluated" }])!;
  assert.match(lone.question, /run-5, was not evaluated/);
  assert.deepEqual(lone.picks.map((p) => p.run), ["run-5", ""]);
});

test("/train deploy asks before it deploys an adapter that did not pass, with --force", async () => {
  const f = fakePi((a) => {
    if (a[0] === "run" && a[1] === "deployable") return { stdout: JSON.stringify([{ id: "run-4", job: "job-4", verdict: "failed" }]) };
    if (a[0] === "run" && a[1] === "deploy") return { stdout: JSON.stringify({ name: "COS (tuned: run-4)", forced: true }) };
    return undefined;
  });
  ext(f.pi);
  const ui = uiCtx({ select: ["Cancel", "run-4: deploy it anyway"], input: [""] });
  await f.train("deploy", ui.ctx);                                     // cancelled: nothing deployed, no name asked
  assert.ok(!f.execs.some((a) => a.includes("deploy")));
  await f.train("deploy", ui.ctx);
  assert.match(ui.shown.at(-2)!, /run-4, failed its evaluation/);      // then its name (the last question)
  assert.deepEqual(f.execs.at(-1), ["--json", "--in-cos", "run", "deploy", "--run", "run-4", "--force", "--yes"]);
  assert.equal(ui.notes.at(-1), "Deployed: COS (tuned: run-4), without a passed evaluation. /train undo takes it back out.");
});

/** Feedback fb-1..fb-3; pr-1 approved from fb-1 and fb-2 (two examples), pr-2 open on fb-3, pr-3 approved as
 *  examples of rule-2 (one example); and one example of an older proposal pr-9 (from feedback: it names no rule). */
function writeExampleState() {
  mkdirSync(join(home, "training"), { recursive: true });
  const existing: any[] = [];
  for (let i = 0; i < 3; i++) existing.push(logic.makeRecord("bad", `why ${i}`, done, meta(existing)));
  writeFileSync(logic.FEEDBACK_FILE, existing.map((r) => JSON.stringify(r) + "\n").join(""));
  writeFileSync(logic.PROPOSALS_FILE, [
    { proposal: "pr-1", event: "proposed", source: "feedback", feedback: ["fb-1", "fb-2"], question: "What is 5 V across 1 kΩ?", understanding: "units",
      examples: [{ prompt: "What is 5 V across 1 kΩ?", context: [{ role: "user", content: "my earlier turn" }], chosen: "5 mA", rejected: "the rated reply" }] },
    { proposal: "pr-1", event: "approved" },
    { proposal: "pr-2", event: "proposed", source: "feedback", feedback: ["fb-3"], question: "my private question", understanding: "u" },
    { proposal: "pr-3", event: "proposed", source: "rule", rule_id: "rule-2", feedback: [], understanding: "Be brief." },
    { proposal: "pr-3", event: "approved" },
  ].map((e) => JSON.stringify(e) + "\n").join(""));
  writeFileSync(logic.SYNTHETIC_FILE, [{ proposal: "pr-1", prompt: "a" }, { proposal: "pr-1", prompt: "b" }, { proposal: "pr-3", prompt: "c" },
    { proposal: "pr-9", prompt: "d" }].map((e) => JSON.stringify(e) + "\n").join(""));
}
const removeExampleState = () => { for (const f of [logic.FEEDBACK_FILE, logic.PROPOSALS_FILE, logic.SYNTHETIC_FILE]) rmSync(f, { force: true }); };

test("the examples are known by where they came from, and the records and each source's examples can be forgotten", () => {
  writeExampleState();
  assert.deepEqual([...logic.proposalSources()], [["pr-1", "feedback"], ["pr-2", "feedback"], ["pr-3", "rule-2"]]);
  assert.equal(logic.ruleIdOf("3"), "rule-3");
  assert.equal(logic.ruleIdOf("Rule-12"), "rule-12");
  assert.equal(logic.ruleIdOf("units"), "");
  assert.match(logic.forgetKindList("user"), /^\/train forget user all deletes your 3 feedback records .*\/train forget synthetic/);
  assert.equal(logic.forgetKindList("synthetic").split("\n").slice(1).join("\n"), "They came from:\n  feedback 3 examples\n  rule-2   1 examples");

  assert.equal(logic.forgetUserData(["fb-1", "fb-2"]), 2);
  assert.deepEqual(logic.readFeedback().map((r) => r.id), ["fb-3"]);
  const events = logic.readFeedback(logic.PROPOSALS_FILE) as any[];
  assert.deepEqual(events.filter((e) => e.proposal === "pr-1").map((e) => [e.event, e.question ?? null]), [["proposed", ""], ["approved", null]]);
  assert.deepEqual(events.find((e) => e.proposal === "pr-1").examples, []);      // its examples repeated the record
  assert.equal(events.find((e) => e.proposal === "pr-2").question, "my private question");   // not made from them
  assert.equal(logic.forgetUserData(["fb-3"]), 1);                                 // pr-2 was open: it goes with fb-3
  assert.deepEqual((logic.readFeedback(logic.PROPOSALS_FILE) as any[]).map((e) => e.proposal), ["pr-1", "pr-1", "pr-3", "pr-3"]);

  assert.equal(logic.forgetSyntheticData(logic.syntheticRowsFor("2") as (row: any) => boolean), 1);
  assert.equal(logic.forgetSyntheticData(logic.syntheticRowsFor("feedback") as (row: any) => boolean), 3);
  assert.equal(logic.countRecords(logic.SYNTHETIC_FILE), 0);
  assert.match(logic.syntheticRowsFor("units") as string, /^There is no units: \/train forget synthetic lists/);
  removeExampleState();
});

test("/train forget user all and forget synthetic ask first, and delete only their kind", async () => {
  writeExampleState();
  const f = fakePi();
  ext(f.pi);
  await f.emit("session_start");
  let ui = uiCtx();
  await f.train("forget user", ui.ctx);
  assert.match(ui.notes.at(-1)!, /^\/train forget user all deletes your 3 feedback records/);
  await f.train("forget user rule-1", ui.ctx);
  assert.equal(ui.notes.at(-1), "usage: /train forget user all (/train forget N deletes one record)");
  await f.train("forget synthetic rule-9", ui.ctx);
  assert.equal(ui.notes.at(-1), "There are no examples to forget (those of rule-9).");

  writeRun({ id: "run-91", stage: "dataset", artifacts: {}, outcome: "" });       // a run reads them: refused
  await f.train("forget synthetic all", ui.ctx);
  assert.match(ui.notes.at(-1)!, /^run-91 is training on your feedback/);
  rmSync(join(RUNS, "run-91"), { recursive: true, force: true });

  ui = uiCtx({ confirm: [true] });
  await f.train("forget user all", ui.ctx);
  assert.match(ui.shown.at(-1)!, /^Delete all 3 feedback records\? .*examples written from them stay \(\/train forget synthetic\)/);
  assert.equal(ui.notes.at(-1), "Deleted 3 feedback records.");
  assert.equal(logic.countRecords(logic.SYNTHETIC_FILE), 4);                       // the examples are another kind

  ui = uiCtx({ confirm: [false, true, true] });
  await f.train("forget synthetic all", ui.ctx);
  assert.match(ui.shown.at(-1)!, /^Delete 4 examples COS wrote \(all of them\)\? No later adapter is trained on them/);
  assert.equal(ui.notes.at(-1), "Nothing deleted.");
  await f.train("forget synthetic rule-2", ui.ctx);
  assert.match(ui.shown.at(-1)!, /^Delete 1 examples COS wrote \(those of rule-2\)/);
  assert.equal(ui.notes.at(-1), "Deleted 1 examples.");
  await f.train("FORGET SYNTHETIC FEEDBACK", ui.ctx);
  assert.equal(ui.notes.at(-1), "Deleted 3 examples.");

  const noUi = uiCtx({ confirm: [true] });
  noUi.ctx.hasUI = false;
  writeExampleState();
  await f.train("forget user all", noUi.ctx);
  assert.equal(noUi.notes.at(-1), "/train forget asks you first: run it in cos.");
  await f.train("forget everything", ui.ctx);
  assert.match(ui.notes.at(-1)!, /^usage: \/train forget N .*\/train forget synthetic all\|feedback\|RULE$/);
  removeExampleState();
});

/** The labelled parts cos-train sends with the fake review's proposal, which the pager draws in colour. */
const UNITS_BLOCKS = [{ kind: "understanding", label: "", body: "You want units." }];

test("with a pager, the review asks in it in the terminal UI and in the select dialog elsewhere (RPC)", async () => {
  const asked: any[] = [];
  const pagerAsk = async (_ctx: any, page: any) => { asked.push(page); return logic.CHOICES.stop; };
  reviewScript.approved = false;
  let f = fakePi(reviewScript());
  logic.wire(f.pi, pagerAsk);
  let ui = uiCtx();
  ui.ctx.mode = "tui";
  ui.ctx.ui.select = async () => { throw new Error("the terminal UI asks in the pager"); };
  await f.train("synthesize", ui.ctx);
  assert.deepEqual(asked, [{ text: "You want units.", blocks: UNITS_BLOCKS, question: "Keep these examples?", options: Object.values(logic.CHOICES) }]);
  assert.equal(ui.notes.at(-1), "Stopped. /train synthesize carries on where you left off.");
  f = fakePi(reviewScript());
  logic.wire(f.pi, pagerAsk);
  ui = uiCtx({ select: [logic.CHOICES.stop] });
  ui.ctx.mode = "rpc";
  await f.train("synthesize", ui.ctx);
  assert.equal(asked.length, 1);
  assert.deepEqual(ui.shown, ["You want units.\n\nKeep these examples?"]);
});

test("/train synthesize reviews the feedback and stops there: nothing is planned or started", async () => {
  reviewScript.approved = false;
  let f = fakePi(reviewScript());
  ext(f.pi);
  let ui = uiCtx({ select: [logic.CHOICES.approve, logic.CHOICES.skip] });
  await f.train("synthesize", ui.ctx);
  assert.ok(f.execs.some((a) => a.join(" ").includes("review approve pr-1")));
  assert.ok(!f.execs.some((a) => a.includes("plan") || a.includes("start")));
  assert.equal(ui.notes.at(-1), "Done: the examples you approved are kept. /train run trains on them.");

  f = fakePi((a) => a[1] === "next" ? { stdout: '{"proposal": null, "text": "", "waiting": 0}' } : a[1] === "list" ? { stdout: "[]" } : undefined);
  ext(f.pi);
  ui = uiCtx();
  await f.train("synthesize", ui.ctx);
  assert.match(ui.notes.at(-1)!, /^Nothing new to synthesize from: .*\/train better THE REPLY YOU WANTED/);

  reviewScript.approved = false;
  f = fakePi(reviewScript());
  ext(f.pi);
  ui = uiCtx({ select: [logic.CHOICES.stop] });
  await f.train("synthesize", ui.ctx);
  assert.equal(ui.notes.at(-1), "Stopped. /train synthesize carries on where you left off.");

  writeRun({ id: "run-92", stage: "train", artifacts: {}, outcome: "" });
  ui = uiCtx();
  await f.train("synthesize", ui.ctx);
  assert.match(ui.notes.at(-1)!, /^run-92 is still going/);
  rmSync(join(RUNS, "run-92"), { recursive: true, force: true });
  ui = uiCtx();
  ui.ctx.hasUI = false;
  await f.train("synthesize", ui.ctx);
  assert.equal(ui.notes.at(-1), "/train synthesize asks you to review what COS wrote: run it in cos.");
});

/** A scripted cos-train with no feedback left to read and two groups of feedback: each review of named feedback shows
 *  one proposal, whose id names its records. */
function groupScript(a: string[]): Reply | undefined {
  const j = (o: any) => ({ stdout: JSON.stringify(o) });
  if (a[0] === "review" && a[1] === "groups") return j([{ feedback: ["fb-1"], question: "What is Ohm's law?", proposals: 1 },
    { feedback: ["fb-2", "fb-3"], question: "Size a resistor", proposals: 0 }]);
  if (a[0] === "review" && a[1] === "next") {
    const ids = a.includes("--feedback") ? a.slice(a.indexOf("--feedback") + 1).filter((x) => /^fb-/.test(x)) : [];
    return ids.length ? j({ proposal: { id: `pr-${ids.join("+")}`, examples: [EXAMPLE] }, text: `Examples of ${ids.join(", ")}.`, waiting: 0 })
      : j({ proposal: null, text: "", waiting: 0 });
  }
  if (a[0] === "review" && a[1] === "approve") return j({ proposal: a[2], examples: 2, pairs: 2 });
  return undefined;
}

test("/train synthesize's words: how many, and of the feedback not yet read, the feedback named, every piece or the menu", () => {
  const recs = [1, 2, 3].map((n) => ({ id: `fb-${n}`, rating: "bad", time: "2027-01-01T00:00:00Z", prompt: `q${n}`, note: "why" })) as any[];
  assert.deepEqual(logic.synthesizeArgs(""), { count: 3, of: "", ids: [] });
  assert.deepEqual(logic.synthesizeArgs("7"), { count: 7, of: "", ids: [] });
  assert.deepEqual(logic.synthesizeArgs("7 1", recs), { count: 7, of: "", ids: ["fb-3"] });        // 1 is the newest listed
  assert.deepEqual(logic.synthesizeArgs("fb-2 3 FB-2", recs), { count: 3, of: "", ids: ["fb-2", "fb-1"] });
  assert.deepEqual(logic.synthesizeArgs("2 ALL"), { count: 2, of: "all", ids: [] });
  assert.deepEqual(logic.synthesizeArgs("4 select"), { count: 4, of: "select", ids: [] });
  assert.equal(logic.synthesizeArgs("2 9", recs), "There is no feedback 9 in /train list (it shows the 3 newest).");
  for (const wrong of ["0", "21", "3 units", "3 rule-2", "all fb-1"])
    assert.match(logic.synthesizeArgs(wrong, recs) as string, /^usage: \/train synthesize \[N\] \[FEEDBACK\.\.\.\|all\|select\]/, wrong);
});

test("/train synthesize writes examples of the feedback named, of every piece in turn, or of the one picked, and never of a rule", async () => {
  const f = fakePi(groupScript);
  ext(f.pi);
  const next = () => f.execs.filter((a) => a[3] === "next").map((a) => a.slice(3).join(" "));
  let ui = uiCtx();
  await f.train("synthesize 2", ui.ctx);                              // nothing left unread: it says how to name some
  assert.deepEqual(next(), ["next --slot abl --count 2"]);
  assert.match(ui.notes.at(-1)!, /^Nothing new to synthesize from: .*\/train synthesize N FEEDBACK/);
  assert.ok(!f.execs.some((a) => a.includes("rules")));

  f.execs.length = 0;
  ui = uiCtx({ select: [logic.CHOICES.approve] });
  await f.train("synthesize 4 fb-1", ui.ctx);                         // named: one proposal, then done
  assert.deepEqual(next(), ["next --slot abl --count 4 --feedback fb-1"]);
  assert.ok(ui.notes.includes("pr-fb-1 approved: 2 examples kept for the next /train run."));
  assert.equal(ui.notes.at(-1), "Done: the examples you approved are kept. /train run trains on them.");

  f.execs.length = 0;
  ui = uiCtx({ select: [logic.CHOICES.approve, logic.CHOICES.skip] });
  await f.train("synthesize all", ui.ctx);                           // every group in turn
  assert.deepEqual(next(), ["next --slot abl --count 3 --feedback fb-1", "next --slot abl --count 3 --feedback fb-2 fb-3"]);
  assert.equal(ui.shown.length, 2);

  f.execs.length = 0;
  const menu: string[][] = [];
  ui = uiCtx({ select: [logic.CHOICES.approve] });
  const answer = ui.ctx.ui.select;
  ui.ctx.ui.select = async (t: string, options: string[]) => { if (t.startsWith("Write")) { menu.push(options); return options[1]; } return answer(t, options); };
  await f.train("synthesize 5 select", ui.ctx);                      // the menu lists each group, with what was written
  assert.deepEqual(menu[0], ["fb-1  What is Ohm's law?  (1 written)", "fb-2 fb-3  Size a resistor"]);
  assert.deepEqual(next(), ["next --slot abl --count 5 --feedback fb-2 fb-3"]);

  ui = uiCtx({ select: [logic.CHOICES.stop] });
  await f.train("synthesize all", ui.ctx);                           // stopped: the later groups are not asked
  assert.equal(ui.notes.at(-1), "Stopped. /train synthesize carries on where you left off.");
  ui = uiCtx();
  await f.train("synthesize 30", ui.ctx);
  assert.match(ui.notes.at(-1)!, /^usage: \/train synthesize/);
});

test("deployChoice follows Options' policy: allow deploys the newest without asking, block only one that passed", () => {
  const failed = { id: "run-4", job: "job-4", verdict: "failed" }, passed = { id: "run-2", job: "job-2", verdict: "passed" };
  assert.deepEqual(logic.deployChoice([failed, passed], "allow"), { question: "", picks: [{ label: "", run: "run-4", force: true }] });
  assert.deepEqual(logic.deployChoice([failed, passed], "block"), { question: "", picks: [{ label: "", run: "run-2", force: false }] });
  assert.equal(logic.deployChoice([failed], "block"), null);
  assert.match(logic.deployChoice([failed], "ask")!.question, /failed its evaluation/);
});

test("the Runs and deployments page: the newest run, then /train's actions as rows", async () => {
  const dir = mkdtempSync(join(home, "runs-page-"));
  const acted: string[] = [];
  const page = logic.runsPage(async (sub: string) => { acted.push(sub); }, dir);
  assert.deepEqual(page.rows().map((r: any) => r.id), ["train:status", "train:run", "train:deploy", "train:undo", "train:list"]);
  assert.equal(page.rows()[0].value, "no run yet");
  mkdirSync(join(dir, "run-7"), { recursive: true });
  writeFileSync(join(dir, "run-7", "run.json"), JSON.stringify({ id: "run-7", stage: "train", done: [] }));
  assert.equal(page.rows()[0].value, "run-7 · train");
  assert.equal(page.rows()[1].id, "train:cancel");                           // a run that is going can be cancelled
  for (const r of page.rows()) await r.run();
  assert.deepEqual(acted, ["status", "cancel", "deploy", "undo", "list"]);
});

test("the example counts /train synthesize offers are the schema's (cartridges/lib/settings.json)", () => {
  const schema = JSON.parse(readFileSync(new URL("../cartridges/lib/settings.json", import.meta.url), "utf8"));
  const s = schema.settings.find((x: any) => x.id === "training.synthCount");
  assert.deepEqual([s.default, s.max, s.min], [logic.DEFAULT_COUNT, logic.MAX_COUNT, 1]);
});

test("goingRun is the newest run while it goes, and none once it ended", () => {
  const dir = mkdtempSync(join(tmpdir(), "going-"));
  mkdirSync(join(dir, "run-2"), { recursive: true });
  writeFileSync(join(dir, "run-2", "run.json"), JSON.stringify({ id: "run-2", stage: "train" }));
  assert.equal(logic.goingRun(dir)?.id, "run-2");
  writeFileSync(join(dir, "run-2", "run.json"), JSON.stringify({ id: "run-2", stage: "done" }));
  assert.equal(logic.goingRun(dir), null);
  rmSync(dir, { recursive: true, force: true });
});

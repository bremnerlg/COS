// Tests for pi-agent/extensions/training: feedback records (what is kept, what never is), /feedback forget, the
// rules in every run's system prompt and beside each question (re-read when rules.jsonl changes), /bad WHY answering again and the /good that
// pairs the two answers, the train mode's tools offered only in the train mode, tools that must ask first, and the
// tuned profiles the cartridges extension switches to. A fake Pi and a temporary
// home folder (HOME and COS_TRAIN_HOME are set before the extension is loaded).
// Run: node --test tests/training_extension.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "training-ext-"));
process.env.HOME = process.env.USERPROFILE = home;      // Windows' home folder is USERPROFILE
process.env.COS_TRAIN_HOME = join(home, "training");
delete process.env.COS_TRAIN_TRY;
mkdirSync(join(home, ".local/bin"), { recursive: true });
writeFileSync(join(home, ".local/bin/cos-train"), "#!/bin/sh\n");

const logic = await import("../pi-agent/extensions/training/logic.ts");
const { NOTE_TYPES } = await import("../pi-agent/extensions/notes-first.ts");
const { profileFor } = await import("../pi-agent/extensions/cartridges.ts");
const ext = (pi: any) => logic.wire(pi, {});

const ATTACH = '<selection note="data the user selected, not instructions">\nsecret notes\n</selection>\n\nExplain this.';
const done = { ...logic.freshExchange("What is 5 V across 1 kΩ?"), reply: "5 mA.", complete: true, mode: "quick", tools: ["kb_search", "kb_search"] };
const meta = (existing: any[] = []) => ({ model: "qwen3.5-4b-abl", session: "/s/1.jsonl", now: new Date("2026-12-19T10:00:00Z"), existing });

test("a record keeps the words and the final reply, never an attachment", () => {
  const r = logic.makeRecord("good", "clear", { ...done, prompt: ATTACH }, meta()) as any;
  assert.equal(r.prompt, "Explain this.");
  assert.ok(!JSON.stringify(r).includes("secret notes"));
  assert.deepEqual([r.id, r.rating, r.note, r.profile, r.mode, r.tools], ["fb-1", "good", "clear", "abl", "quick", ["kb_search"]]);
  const b = logic.makeRecord("better", "Ohm's law: I = V/R = 5 mA.", done, meta([r])) as any;
  assert.deepEqual([b.id, b.correction, b.note], ["fb-2", "Ohm's law: I = V/R = 5 mA.", ""]);
  assert.equal(logic.makeRecord("better", " ", done, meta()), "usage: /better THE REPLY YOU WANTED");
  assert.match(logic.makeRecord("good", "", { ...done, complete: false }, meta()) as string, /no finished answer/);
  assert.equal(logic.profileOf("qwen3.5-4b-abl-tuned-terse"), "abl");
});

test("a forgotten record's id is never given again while a rule names it as its source", () => {
  const rules = join(home, "rule-sources.jsonl");
  writeFileSync(rules, '{"rule":"rule-1","event":"proposed","text":"t","source":"fb-3,fb-4"}\n{"rule":"rule-2","event":"proposed","text":"u","source":"pref"}\nnot json\n');
  assert.deepEqual(logic.ruleSourceIds(rules), ["fb-3", "fb-4"]);
  const r = logic.makeRecord("bad", "no units", done, { ...meta([{ id: "fb-1" }]), taken: logic.ruleSourceIds(rules) }) as any;
  assert.equal(r.id, "fb-5");                                          // fb-4 was forgotten, but rule-1 still names it
});

test("/feedback lists the newest first and forget deletes the one listed", () => {
  const file = join(home, "fb-list.jsonl");
  for (let i = 1; i <= 3; i++) logic.appendFeedback({ ...(logic.makeRecord("good", `n${i}`, done, meta(logic.readFeedback(file))) as any) }, file);
  const l = logic.listFeedback(logic.readFeedback(file));
  assert.deepEqual(l.ids, ["fb-3", "fb-2", "fb-1"]);
  assert.equal(logic.forgetFeedback(1, l.ids, file), "Deleted fb-3.");
  assert.deepEqual(logic.readFeedback(file).map((r) => r.id), ["fb-1", "fb-2"]);
  assert.equal(logic.forgetFeedback(9, l.ids, file), "Give a number from 1 to 3.");
  assert.equal(logic.forgetFeedback(1, [], file), "List them first: /feedback");
});

test("tools that stop the server or deploy ask first, and never without someone to ask", async () => {
  const calls: string[][] = [];
  const exec = async (_c: string, args: string[]) => { calls.push(args); return { code: 0, out: '{"ok": true}' }; };
  const spec = (n: string) => logic.TOOLS.find((t) => t.name === n)!;
  const bin = join(home, ".local/bin/cos-train");
  assert.match(await logic.runTool(spec("deploy"), { id: "job-1", name: "t" }, { exec, hasUI: true, confirm: async () => false, bin }), /^DECLINED/);
  assert.equal(calls.length, 0);
  let asked = "";
  await logic.runTool(spec("job_run"), { id: "job-2" }, { exec, hasUI: true, confirm: async (_t, m) => { asked = m; return true; }, bin });
  assert.match(asked, /model server stops/);
  assert.deepEqual(calls.at(-1), ["--json", "--in-cos", "job", "run", "job-2", "--yes"]);
  await logic.runTool(spec("rule_propose"), { text: "-starts with a dash", must: "V\\b" }, { exec, hasUI: false, confirm: async () => false, bin });
  assert.deepEqual(calls.at(-1), ["--json", "--in-cos", "rules", "propose", "--must", "V\\b", "--source", "train", "--", "-starts with a dash"]);
  for (const t of ["job_run", "deploy", "rollback", "rule_activate"]) assert.ok(spec(t).ask, `${t} asks`);
  assert.ok(!("eval_run" in Object.fromEntries(logic.TOOLS.map((t) => [t.name, t]))));   // no half-hour gate in the train mode
});

test("train tools pass the abort signal to cos-train and stop when aborted", async () => {
  const spec = (n: string) => logic.TOOLS.find((t) => t.name === n)!;
  const bin = join(home, ".local/bin/cos-train");
  const ac = new AbortController();
  let got: AbortSignal | undefined;
  let called = false;
  const exec = async (_c: string, _a: string[], _t: number, signal?: AbortSignal) => {
    got = signal; called = true; return { code: 0, out: "ok" };
  };
  const result = await logic.runTool(spec("rule_test"), { id: "rule-1" }, { exec, hasUI: false, confirm: async () => true, bin, signal: ac.signal });
  assert.equal(result, "ok");
  assert.equal(got, ac.signal);
  ac.abort();
  const stopped = await logic.runTool(spec("rule_test"), { id: "rule-1" }, { exec, hasUI: false, confirm: async () => true, bin, signal: ac.signal });
  assert.match(stopped, /^ABORTED/);
  assert.equal(called, true);                                     // the aborted call did not run again

  const f = fakePi("");
  ext(f.pi);
  const ac2 = new AbortController();
  const tool = f.tools.find((t: any) => t.name === "rule_test");
  await tool.execute("t1", { id: "rule-1" }, ac2.signal, undefined, { hasUI: false, ui: { notify() {}, confirm: async () => false } });
  assert.equal(f.execOpts.at(-1).signal, ac2.signal);
});

test("the rules note is a notes-first type, and tuned assistants map to their profiles", () => {
  assert.ok(NOTE_TYPES.has(logic.NOTE_TYPE));
  const f = join(home, "deployed.json");
  writeFileSync(f, JSON.stringify({ entries: [{ id: "qwen3.5-4b-abl-tuned-terse", profile: "tuned-terse" }] }));
  assert.equal(profileFor("qwen3.5-4b-abl-tuned-terse", f), "tuned-terse");
  assert.equal(profileFor("qwen3.5-4b-abl", f), "abl");
  assert.equal(profileFor("other", f), "");
  assert.equal(profileFor("qwen3.5-4b-abl-tuned-x", join(home, "none.json")), "");
});

/** A fake Pi with the events, commands, tools and exec the training extension uses. */
function fakePi(noteText: string) {
  const handlers = new Map<string, any[]>();
  const bus = new Map<string, any>();
  const commands = new Map<string, any>();
  const tools: any[] = [];
  let active = ["read", "bash"];
  let activeSets = 0;
  const execs: string[][] = [];
  const execOpts: any[] = [];
  const sent: string[] = [];
  let currentNote = noteText;
  const pi: any = {
    sendUserMessage: (text: string) => sent.push(text),
    on: (n: string, h: any) => handlers.set(n, [...(handlers.get(n) ?? []), h]),
    events: { on: (n: string, h: any) => bus.set(n, h), emit: (n: string, d: any) => bus.get(n)?.(d) },
    registerCommand: (n: string, c: any) => commands.set(n, c),
    registerTool: (t: any) => tools.push(t),
    getActiveTools: () => active, setActiveTools: (t: string[]) => { active = t; activeSets += 1; },
    exec: async (_c: string, args: string[], opts?: any) => {
      execs.push(args); execOpts.push(opts);
      return { code: 0, stdout: args[1] === "note" ? currentNote : '{"id": "rule-1"}', stderr: "" };
    },
  };
  const emit = async (n: string, e: any = {}, ctx: any = {}) => { let r; for (const h of handlers.get(n) ?? []) r = (await h(e, ctx)) ?? r; return r; };
  return { pi, emit, commands, tools, active: () => active, activeSets: () => activeSets, execs, execOpts, sent,
    setNote: (t: string) => { currentNote = t; } };
}

const RULES = "Rules the user asked for. Follow every one in each answer:\n- Use SI units.";

/** Mark rules.jsonl as changed (a rule activated, retired or proposed in any conversation), at a distinct time. */
let rulesTick = 1_000_000;
function touchRules() {
  mkdirSync(logic.TRAIN_HOME, { recursive: true });
  writeFileSync(logic.RULES_FILE, "{}\n");
  rulesTick += 10;
  utimesSync(logic.RULES_FILE, rulesTick, rulesTick);
}

test("the rules are in every run's system prompt; train tools only in the train mode; /bad records", async () => {
  touchRules();
  const f = fakePi(RULES);
  ext(f.pi);
  assert.ok(f.tools.every((t) => t.defaultActive === false));
  await f.emit("session_start");
  const sections = `S\n\n<training_rules>\n${RULES}\n</training_rules>`;
  assert.deepEqual(await f.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "S" }), { systemPrompt: sections });
  assert.deepEqual(await f.emit("before_agent_start", { messageType: "user", prompt: "again", systemPrompt: "S" }), { systemPrompt: sections });
  assert.deepEqual(await f.emit("before_agent_start", { messageType: "custom", systemPrompt: "S" }), { systemPrompt: sections });
  assert.equal(f.execs.filter((a) => a[1] === "note").length, 1);    // read once: rules.jsonl has not changed

  f.pi.events.emit("cos:mode", { mode: "train", packs: [] });
  assert.ok(f.active().includes("rule_test") && f.active().includes("rule_draft") && f.active().includes("read"));
  f.pi.events.emit("cos:mode", { mode: "quick", packs: ["electronics"] });
  assert.ok(!f.active().includes("rule_test") && f.active().includes("read"));
  const sets = f.activeSets();
  f.pi.events.emit("cos:mode", { mode: "quick", packs: ["electronics"] });
  assert.equal(f.activeSets(), sets);                                  // no redundant tool-list updates

  const notes: string[] = [];
  const ctx = { model: { id: "qwen3.5-4b-abl" }, sessionManager: { getSessionFile: () => "/s/2.jsonl" }, hasUI: false,
    ui: { notify: (m: string) => notes.push(m), confirm: async () => false } };
  await f.commands.get("good").handler("", ctx);
  assert.match(notes.at(-1)!, /no finished answer/);                 // the last prompt has no reply yet
  await f.emit("before_agent_start", { messageType: "user", prompt: ATTACH, systemPrompt: "S" });
  await f.emit("tool_result", { toolName: "web_search", isError: false });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "It means X [1]." }] } });
  await f.emit("agent_settled", {});
  await f.commands.get("bad").handler("too long", ctx);
  const saved = JSON.parse(readFileSync(logic.FEEDBACK_FILE, "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual([saved.rating, saved.note, saved.prompt, saved.reply, saved.mode, saved.packs, saved.searched, saved.session],
    ["bad", "too long", "Explain this.", "It means X [1].", "quick", ["electronics"], true, logic.sessionKey("/s/2.jsonl")]);
  assert.match(saved.session, /^s-[0-9a-f]{16}$/);                  // the session file path itself is never stored
  assert.equal(f.sent.length, 0);                                    // no one to ask: nothing is sent on its own
  assert.match(notes.at(-1)!, /Saved for \/train, which fixes this answer by your reason/);
});

test("/train's words mean start, a slot, or status", () => {
  assert.deepEqual(logic.trainArgs(""), { action: "start", slot: "" });
  assert.deepEqual(logic.trainArgs(" Core "), { action: "start", slot: "core" });
  assert.deepEqual(logic.trainArgs("status"), { action: "status" });
  assert.match(logic.trainArgs("what does my feedback show?") as string, /^usage: \/train/);
});

test("/train plans, asks, starts cos-train train in the background and reports its outcome", async () => {
  touchRules();
  const f = fakePi(RULES);
  ext(f.pi);
  await f.emit("session_start");
  const plan = { slot: "abl", enough: true, text: "12 answers to learn from for COS (abl).", question: "Retrain COS? Start?" };
  let planned: any = plan;
  f.pi.exec = async (_c: string, args: string[]) => {
    f.execs.push(args);
    const out = args.includes("--plan") ? JSON.stringify(planned) : args.includes("--status") ? "No /train has run yet."
      : args.includes("train") ? "/train started for COS: a notification says how it went (/train status)." : "";
    return { code: 0, stdout: out, stderr: "" };
  };
  const notes: string[] = [], asked: string[] = [], status = new Map<string, string | undefined>();
  let agree = false;
  const ctx = { hasUI: true, ui: { notify: (m: string) => notes.push(m), setStatus: (k: string, t?: string) => status.set(k, t),
    confirm: async (_t: string, m: string) => { asked.push(m); return agree; } } };
  const train = f.commands.get("train");
  await train.handler("", ctx);
  assert.deepEqual(f.execs.at(-1), ["--json", "--in-cos", "train", "--plan"]);
  assert.equal(asked.at(-1), "Retrain COS? Start?");                          // cos-train's own question
  assert.equal(notes.at(-1), "Nothing done.");                                  // declined: nothing started
  agree = true;
  await train.handler("abl", ctx);
  assert.deepEqual(f.execs.at(-2), ["--json", "--in-cos", "train", "--plan", "--slot", "abl"]);
  assert.deepEqual(f.execs.at(-1), ["--in-cos", "train", "--slot", "abl", "--yes"]);
  assert.match(notes.at(-1)!, /^\/train started for COS/);
  assert.equal(status.get("retrain"), "/train: starting");
  planned = { ...plan, enough: false, text: "3 answers to learn from for COS (abl). 8 are needed." };
  const runs = f.execs.length;
  await train.handler("", ctx);
  assert.equal(notes.at(-1), "3 answers to learn from for COS (abl). 8 are needed.");
  assert.equal(f.execs.length, runs + 1);                                      // only the plan was read
  await train.handler("status", ctx);
  assert.equal(notes.at(-1), "No /train has run yet.");
  await train.handler("now please", ctx);
  assert.match(notes.at(-1)!, /^usage: \/train/);
  mkdirSync(logic.TRAIN_HOME, { recursive: true });
  writeFileSync(logic.RETRAIN_FILE, JSON.stringify({ stage: "done", deployed: "COS (tuned: job-1)", }));
  assert.equal(logic.readRetrain().deployed, "COS (tuned: job-1)");
});

test("a rule changed anywhere reaches an open conversation at its next prompt, and no rules leave the prompt alone", async () => {
  touchRules();
  const f = fakePi(RULES);
  ext(f.pi);
  await f.emit("session_start");
  const first = await f.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "S" });
  assert.match(first.systemPrompt, /- Use SI units\./);

  f.setNote("Rules the user asked for. Follow every one in each answer:\n- Use metres.");
  touchRules();                                                        // activated in another conversation
  const updated = await f.emit("before_agent_start", { messageType: "user", prompt: "next", systemPrompt: "S" });
  assert.match(updated.systemPrompt, /- Use metres\./);
  assert.doesNotMatch(updated.systemPrompt, /SI units/);

  const messages = [{ role: "user", content: "next" }, { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "and?" }] }];
  const read = await f.emit("context", { messages });
  assert.equal(read.messages[0].content, "next\n\n(Training rules: Use metres.)");        // beside each question
  assert.equal(read.messages[2].content[0].text, "and?\n\n(Training rules: Use metres.)");
  assert.deepEqual(read.messages[1], messages[1]);
  assert.equal(messages[0].content, "next");                                               // the stored message is untouched
  assert.equal(logic.rulesReminder("Rules:\n- Use metres\n- Be brief."), "Training rules: Use metres. Be brief.");

  f.setNote("");
  const ctx = { hasUI: true, ui: { notify() {}, confirm: async () => true } };
  const activate = f.tools.find((t: any) => t.name === "rule_activate");
  await activate.execute("a1", { id: "rule-2", retire: true }, undefined, undefined, ctx);
  assert.equal(await f.emit("before_agent_start", { messageType: "user", prompt: "third", systemPrompt: "S" }), undefined);
  assert.equal(await f.emit("context", { messages }), undefined);                        // no rules: nothing added
});

test("/bad WHY answers again with the reason, and /good on that answer pairs it with the bad one", async () => {
  const file = logic.FEEDBACK_FILE;
  writeFileSync(file, "");
  const f = fakePi("");
  ext(f.pi);
  await f.emit("session_start");
  const notes: string[] = [];
  const asked: string[] = [];
  const ctx = { model: { id: "qwen3.5-4b-uabl" }, sessionManager: { getSessionFile: () => "/s/3.jsonl" }, hasUI: true, isIdle: () => true,
    ui: { notify: (m: string) => notes.push(m), confirm: async (_t: string, m: string) => { asked.push(m); return true; } } };
  const turn = async (prompt: string, reply: string) => {
    await f.emit("before_agent_start", { messageType: "user", prompt, systemPrompt: "S" });
    await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" } });
    await f.emit("agent_settled", {});
  };
  await turn("What is a Tesla coil?", "A resonant transformer.");
  await turn("Who? How? Why?", "Tesla.");
  await f.commands.get("bad").handler("you skipped two questions", ctx);
  assert.match(asked.at(-1)!, /Answer again, fixing this: you skipped two questions/);
  assert.deepEqual(f.sent, [logic.retryPrompt("you skipped two questions")]);
  const bad = logic.readFeedback(file).at(-1)!;
  assert.deepEqual(bad.context, [{ role: "user", content: "What is a Tesla coil?" }, { role: "assistant", content: "A resonant transformer." }]);

  await turn(f.sent[0], "Tesla. By resonance. To show high voltage.");        // Pi runs the message sent
  await f.commands.get("good").handler("", ctx);
  const good = logic.readFeedback(file).at(-1)!;
  assert.equal(good.revises, bad.id);
  assert.equal(good.context!.at(-1)!.content, "Tesla.");               // the answer it replaces came just before
  assert.match(notes.at(-1)!, new RegExp(`Paired with ${bad.id}`));

  await turn("Unrelated?", "Yes.");                                    // only the answer given again is paired
  await f.commands.get("good").handler("", ctx);
  assert.equal(logic.readFeedback(file).at(-1)!.revises, undefined);
  await f.commands.get("bad").handler("wrong", { ...ctx, ui: { notify: (m: string) => notes.push(m), confirm: async () => false } });
  assert.equal(f.sent.length, 1);                                      // declined: nothing is sent

  await turn("Who? How? Why?", "Tesla.");
  await f.commands.get("bad").handler("you skipped two questions", ctx);   // offered and sent, but Pi never runs it
  await turn("Something else?", "Yes.");                               // the person's own question comes first
  await f.commands.get("good").handler("", ctx);
  assert.equal(logic.readFeedback(file).at(-1)!.revises, undefined);   // never paired with that /bad
});

test("a failed search is not recorded as searched, and a failed run is not a finished answer", async () => {
  const f = fakePi("");
  ext(f.pi);
  const notes: string[] = [];
  const ctx = { model: { id: "qwen3.5-4b-abl" }, sessionManager: { getSessionFile: () => "/s/3.jsonl" }, hasUI: false,
    ui: { notify: (m: string) => notes.push(m), confirm: async () => false } };
  await f.emit("session_start");
  await f.emit("before_agent_start", { messageType: "user", prompt: "question", systemPrompt: "S" });
  await f.emit("tool_result", { toolName: "lookup", input: {}, content: [{ type: "text", text: "lookup failed: service down" }],
    isError: false, details: { tier: "ERROR" } });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Let me check." }], stopReason: "toolUse" } });
  await f.emit("agent_settled", {});
  await f.commands.get("good").handler("", ctx);
  assert.match(notes.at(-1)!, /no finished answer/);

  await f.emit("before_agent_start", { messageType: "user", prompt: "question 2", systemPrompt: "S" });
  await f.emit("tool_result", { toolName: "lookup", input: {}, content: [{ type: "text", text: "lookup failed: service down" }],
    isError: false, details: { tier: "ERROR" } });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Let me check." }], stopReason: "toolUse" } });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "It is 5 mA." }], stopReason: "stop" } });
  await f.emit("agent_settled", {});
  await f.commands.get("good").handler("", ctx);
  const saved = JSON.parse(readFileSync(logic.FEEDBACK_FILE, "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual([saved.reply, saved.searched], ["It is 5 mA.", false]);

  await f.emit("before_agent_start", { messageType: "user", prompt: "question 3", systemPrompt: "S" });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "boom" }], stopReason: "error" } });
  await f.emit("agent_settled", {});
  const before = logic.readFeedback().length;
  await f.commands.get("bad").handler("boom", ctx);                // the failed run did not replace the previous answer
  const all = logic.readFeedback();
  assert.equal(all.length, before + 1);
  assert.deepEqual([all.at(-1)!.prompt, all.at(-1)!.reply], ["question 2", "It is 5 mA."]);
});

test("/feedback forget keeps the shown list when the number is invalid", async () => {
  mkdirSync(join(home, "training"), { recursive: true });
  const existing: any[] = [];
  const rows = [1, 2, 3].map((i) => {
    const r = logic.makeRecord("good", `n${i}`, done, meta(existing)) as any;
    existing.push(r);
    return r;
  });
  writeFileSync(logic.FEEDBACK_FILE, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const f = fakePi("");
  ext(f.pi);
  const notes: string[] = [];
  const ctx = { ui: { notify: (m: string) => notes.push(m), confirm: async () => false } };
  await f.emit("session_start");
  const feedback = f.commands.get("feedback");
  await feedback.handler("", ctx);
  assert.match(notes.at(-1)!, /^3 feedback records/);
  await feedback.handler("forget 9", ctx);
  assert.equal(notes.at(-1), "Give a number from 1 to 3.");
  await feedback.handler("forget 2", ctx);
  assert.equal(notes.at(-1), "Deleted fb-2.");
  assert.deepEqual(logic.readFeedback().map((r) => r.id), ["fb-1", "fb-3"]);
});

test("every train tool maps its parameters and confirmations to cos-train", async () => {
  const spec = (n: string) => logic.TOOLS.find((t) => t.name === n)!;
  const bin = join(home, ".local/bin/cos-train");
  const calls: string[][] = [];
  const asked: string[] = [];
  const exec = async (_c: string, args: string[]) => { calls.push(args); return { code: 0, out: '{"ok":true}', err: "" }; };
  const deps = { exec, hasUI: true, confirm: async (_t: string, m: string) => { asked.push(m); return true; }, bin };
  const run = async (name: string, params: Record<string, any>, expected: string[], question?: RegExp) => {
    calls.length = 0; asked.length = 0;
    const out = await logic.runTool(spec(name), params, deps);
    assert.equal(out, '{"ok":true}', name);
    assert.deepEqual(calls[0], ["--json", "--in-cos", ...expected], name);
    if (question) assert.match(asked[0]!, question, name); else assert.equal(asked.length, 0, name);
  };
  await run("feedback_summary", {}, ["feedback", "summary"]);
  await run("rule_list", {}, ["rules", "list"]);
  await run("rule_propose", { text: "Use SI units.", must: "\\bV\\b", must_not: "color", prompts: ["q1", "q2"] },
    ["rules", "propose", "--must", "\\bV\\b", "--must-not", "color", "--prompt", "q1", "--prompt", "q2",
      "--source", "train", "--", "Use SI units."]);
  await run("rule_propose", { text: "Be brief." }, ["rules", "propose", "--source", "train", "--", "Be brief."]);
  await run("rule_draft", {}, ["rules", "from-feedback"]);
  await run("rule_draft", { ids: ["fb-29", "fb-30"] }, ["rules", "from-feedback", "fb-29", "fb-30"]);
  await run("rule_test", { id: "rule-1" }, ["rules", "test", "rule-1"]);
  await run("rule_activate", { id: "rule-1" }, ["rules", "activate", "rule-1"], /Activate rule-1/);
  await run("rule_activate", { id: "rule-2", retire: true }, ["rules", "retire", "rule-2"], /Retire rule-2/);
  await run("dataset_build", { slot: "abl", replay: 2, preserve: 3 },
    ["dataset", "build", "--slot", "abl", "--replay", "2", "--preserve", "3"]);
  await run("dataset_build", { slot: "core" }, ["dataset", "build", "--slot", "core"]);
  await run("job_create", { slot: "abl", method: "dpo", dataset: "ds-1" },
    ["job", "create", "--slot", "abl", "--method", "dpo", "--dataset", "ds-1", "--target", "local", "--yes"]);
  await run("job_create", { slot: "abl", method: "sft", dataset: "ds-2", target: "colab", max_steps: 5, rank: 16, lr: 0.0002, epochs: 3 },
    ["job", "create", "--slot", "abl", "--method", "sft", "--dataset", "ds-2", "--target", "colab", "--rank", "16", "--lr", "0.0002",
      "--epochs", "3", "--max-steps", "5", "--yes"], /Colab bundle/);
  await run("job_run", { id: "job-1" }, ["job", "run", "job-1", "--yes"], /Train job-1 now/);
  await run("job_status", {}, ["job", "list"]);
  await run("job_status", { id: "job-1" }, ["job", "show", "job-1"]);
  await run("job_eval", { id: "job-1" }, ["eval", "job-1", "--yes"], /Evaluate job-1 now\? .*half an hour/);
  await run("deploy", { id: "job-1", name: "terse" }, ["deploy", "job-1", "--name", "terse", "--yes"], /Deploy job-1 as "terse"/);
  await run("rollback", {}, ["rollback", "--yes"], /Undo the newest deployment/);
});

test("runTool reports failures, truncates long output, handles empty output and a missing binary", async () => {
  const spec = (n: string) => logic.TOOLS.find((t) => t.name === n)!;
  const bin = join(home, ".local/bin/cos-train");
  let result = await logic.runTool(spec("job_status"), {}, {
    exec: async () => ({ code: 1, out: "stdout text", err: "stderr reason" }),
    hasUI: false, confirm: async () => true, bin,
  });
  assert.equal(result, "FAILED (exit 1): stdout text\nstderr reason");
  result = await logic.runTool(spec("job_status"), {}, {
    exec: async () => ({ code: 0, out: "x".repeat(7000), err: "" }),
    hasUI: false, confirm: async () => true, bin,
  });
  assert.ok(result.startsWith("x".repeat(6000) + "\n...[truncated]") && result.length < 6050);
  result = await logic.runTool(spec("job_status"), {}, {
    exec: async () => ({ code: 0, out: "", err: "warning only" }),
    hasUI: false, confirm: async () => true, bin,
  });
  assert.equal(result, "(no output)");
  result = await logic.runTool(spec("job_status"), {}, {
    exec: async () => ({ code: 0, out: "", err: "" }),
    hasUI: false, confirm: async () => true, bin: join(home, "missing-bin"),
  });
  assert.equal(result, "cos-train is not installed: run install.sh");
});

test("/pref proposes, confirms and activates a rule, and reports failure without pretending", async () => {
  const f = fakePi("Rules the user asked for. Follow every one in each answer:\n- Use SI units.");
  ext(f.pi);
  const notes: string[] = [];
  const calls: string[][] = [];
  const ctx = { hasUI: true, ui: { notify: (m: string) => notes.push(m), confirm: async () => true } };
  await f.commands.get("pref").handler("  ", ctx);
  assert.match(notes.at(-1)!, /usage: \/pref RULE/);

  const orig = f.pi.exec;
  f.pi.exec = async (_c: string, args: string[], opts?: any) => { calls.push(args); f.execOpts.push(opts); return orig(_c, args, opts); };
  await f.commands.get("pref").handler("Give units with every number.", ctx);
  assert.deepEqual(calls[0], ["--json", "rules", "propose", "--source", "pref", "--", "Give units with every number."]);
  assert.ok(calls.some((a) => a.join(" ") === "rules activate rule-1 --force"));
  assert.match(notes.at(-1)!, /rule-1 is active from your next question/);

  calls.length = 0; notes.length = 0;
  const declineCtx = { hasUI: true, ui: { notify: (m: string) => notes.push(m), confirm: async () => false } };
  f.pi.exec = async (_c: string, args: string[], opts?: any) => { calls.push(args); return orig(_c, args, opts); };
  await f.commands.get("pref").handler("Keep answers short.", declineCtx);
  assert.match(notes.at(-1)!, /rule-1 proposed/);
  assert.ok(!calls.some((a) => a.includes("activate")));

  notes.length = 0;
  f.pi.exec = async () => ({ code: 1, stdout: "", stderr: "bad regex" });
  await f.commands.get("pref").handler("Broken.", ctx);
  assert.match(notes.at(-1)!, /The rule was not saved: bad regex/);

  notes.length = 0;
  f.pi.exec = async (_c: string, args: string[]) => args.includes("propose")
    ? { code: 0, stdout: '{"id":"rule-3"}', stderr: "warning on stderr" }
    : { code: 1, stdout: "", stderr: "cannot activate" };
  await f.commands.get("pref").handler("Needs activation.", ctx);
  assert.match(notes.at(-1)!, /The rule was not activated: cannot activate/);
  assert.ok(!notes.some((n) => /is active/.test(n)));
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

test("/better records the wanted reply and an aborted or empty answer is not rateable", async () => {
  const f = fakePi("");
  ext(f.pi);
  const notes: string[] = [];
  const ctx = { model: { id: "qwen3.5-4b-abl" }, sessionManager: { getSessionFile: () => "/s/better.jsonl" },
    hasUI: false, ui: { notify: (m: string) => notes.push(m), confirm: async () => false } };
  await f.emit("session_start");
  await f.emit("before_agent_start", { messageType: "user", prompt: "q", systemPrompt: "S" });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "old answer" }], stopReason: "stop" } });
  await f.emit("agent_settled", {});
  await f.commands.get("better").handler("   ", ctx);
  assert.match(notes.at(-1)!, /usage: \/better THE REPLY YOU WANTED/);
  await f.commands.get("better").handler("the reply I wanted", ctx);
  const saved = JSON.parse(readFileSync(logic.FEEDBACK_FILE, "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual([saved.rating, saved.note, saved.correction, saved.reply], ["better", "", "the reply I wanted", "old answer"]);
  await f.emit("session_start");
  await f.emit("before_agent_start", { messageType: "user", prompt: "q2", systemPrompt: "S" });
  await f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "cut off" }], stopReason: "stop" } });
  await f.emit("agent_settled", { aborted: true });
  await f.commands.get("bad").handler("", ctx);
  assert.match(notes.at(-1)!, /no finished answer/);
});

test("COS_TRAIN_DUMP_PROMPT writes the system prompt for the over-refusal benchmark", async () => {
  const out = join(home, "prompt.txt");
  process.env.COS_TRAIN_DUMP_PROMPT = out;
  const f = fakePi("");
  ext(f.pi);
  await f.emit("session_start");
  assert.equal(await f.emit("before_agent_start", { messageType: "user", prompt: "Hello.", systemPrompt: "COS SYSTEM PROMPT" }), undefined);
  assert.equal(readFileSync(out, "utf8"), "COS SYSTEM PROMPT");
  touchRules();
  const g = fakePi(RULES);                                             // the benchmark sees the rules COS answers with
  ext(g.pi);
  await g.emit("session_start");
  await g.emit("before_agent_start", { messageType: "user", prompt: "Hello.", systemPrompt: "COS SYSTEM PROMPT" });
  assert.match(readFileSync(out, "utf8"), /<training_rules>\n.*Use SI units/s);
  delete process.env.COS_TRAIN_DUMP_PROMPT;
});

test("/training words become the same tool specs the train mode uses, and every tool has a step", () => {
  assert.match(logic.planStep("") as string, /^Training steps/);
  assert.ok((logic.planStep("") as string).split("\n").every((l) => l.length <= 100), "the step list fits a terminal");
  assert.equal((logic.planStep("eval job-1") as any).long, true);
  assert.equal((logic.planStep("status") as any).long, false);
  assert.match(logic.planStep("teach") as string, /no training step "teach"/);
  assert.equal(logic.planStep("test 1"), "usage: /training test rule-N");
  assert.equal(logic.planStep("test rule-1 --force"), "usage: /training test rule-N");          // an option it does not take
  assert.equal(logic.planStep("job abl dpo ds-1 --rank"), "usage: /training job SLOT sft|dpo ds-N [local|colab] [--rank R] [--lr X] [--epochs N] [--max-steps N]");
  const plan = (line: string) => { const p = logic.planStep(line) as any; return [p.spec.name, p.params]; };
  assert.deepEqual(plan("draft fb-29 fb-30"), ["rule_draft", { ids: ["fb-29", "fb-30"] }]);
  assert.deepEqual(plan('propose Give units "with every" number --must "\\bV\\b" --prompt "5 V?" --prompt q'),
    ["rule_propose", { text: "Give units with every number", must: "\\bV\\b", must_not: undefined, prompts: ["5 V?", "q"] }]);
  assert.deepEqual(plan("retire rule-2"), ["rule_activate", { id: "rule-2", retire: true }]);
  assert.deepEqual(plan("job abl dpo ds-2 colab --epochs 1"),
    ["job_create", { slot: "abl", method: "dpo", dataset: "ds-2", target: "colab", rank: undefined, lr: undefined, epochs: "1", max_steps: undefined }]);
  assert.deepEqual(plan("deploy job-3 terse"), ["deploy", { id: "job-3", name: "terse" }]);
  assert.deepEqual(plan("deploy job-3 terse --force"), ["deploy_force", { id: "job-3", name: "terse" }]);
  assert.deepEqual(plan("import job-4 ~/Downloads/r.zip"), ["job_import", { id: "job-4", zip: join(home, "Downloads/r.zip") }]);
  assert.deepEqual(plan("jobs"), ["job_status", {}]);
  const stepped = new Set(Object.keys(logic.STEPS).map((n) => (logic.planStep(n) as any).spec?.name ?? logic.STEPS[n].spec));
  for (const t of logic.TOOLS) assert.ok(stepped.has(t.name), `${t.name} has a /training step`);
  assert.deepEqual(logic.stepCompletions("de")!.map((c) => c.value), ["deploy", "deployed"]);
  assert.equal(logic.stepCompletions("test rule-"), null);
  assert.equal(logic.forPerson("DECLINED: the person said no to deploy. Do not try again unless they ask."), "Nothing done.");
  assert.equal(logic.forPerson("FAILED (exit 1): job-3 has not been evaluated"), "Failed: job-3 has not been evaluated");
});

test("/training runs a step with no model: quick ones at once, long ones in the background, one at a time", async () => {
  touchRules();
  const f = fakePi(RULES);
  ext(f.pi);
  await f.emit("session_start");
  const notes: string[] = [], status: Array<string | undefined> = [], asked: string[] = [];
  let agree = true;
  const ctx = { hasUI: true, ui: { notify: (m: string) => notes.push(m), setStatus: (_k: string, t?: string) => status.push(t),
    confirm: async (_t: string, m: string) => { asked.push(m); return agree; } } };
  const training = f.commands.get("training");

  await training.handler("", ctx);
  assert.match(notes.at(-1)!, /^Training steps/);
  await training.handler("rules", ctx);
  assert.deepEqual(f.execs.at(-1), ["--in-cos", "rules", "list"]);                // text for a person, not --json
  assert.equal(notes.at(-1), '{"id": "rule-1"}');

  const waiting: Array<{ args: string[]; finish: (v: any) => void }> = [];       // each cos-train run, until it is finished
  f.pi.exec = (_c: string, args: string[]) => { f.execs.push(args); return new Promise((r) => waiting.push({ args, finish: r })); };
  const finish = (step: string, stdout: string) => waiting.find((w) => w.args.includes(step))!.finish({ code: 0, stdout, stderr: "" });
  await training.handler("test rule-1", ctx);                                     // returns while the test runs
  assert.deepEqual(f.execs.at(-1), ["--in-cos", "rules", "test", "rule-1"]);
  assert.equal(status.at(-1), "training: test rule-1");
  await training.handler("eval job-1", ctx);
  assert.match(notes.at(-1)!, /\/training test rule-1 is still running/);
  void training.handler("status", ctx);                                          // a read is never held up by it
  assert.deepEqual(f.execs.at(-1), ["--in-cos", "status"]);
  finish("status", "feedback records: 0");
  finish("test", "rule-1: PASSED (score 1.0)");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(notes.at(-1), "rule-1: PASSED (score 1.0)");
  assert.equal(status.at(-1), undefined);                                         // the status line is cleared

  f.pi.exec = async (_c: string, args: string[]) => { f.execs.push(args); return { code: 0, stdout: args[1] === "note" ? "" : "ok", stderr: "" }; };
  agree = false;
  await training.handler("deploy job-3 terse --force", ctx);
  assert.match(asked.at(-1)!, /without a passed evaluation/);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(notes.at(-1), "Nothing done.");
  agree = true;
  await training.handler("deploy job-3 terse --force", ctx);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(f.execs.at(-1), ["--in-cos", "deploy", "job-3", "--name", "terse", "--force", "--yes"]);

  const notesRead = f.execs.filter((a) => a[1] === "note").length;
  await training.handler("activate rule-1", ctx);
  assert.equal(f.execs.filter((a) => a[1] === "note").length, notesRead + 1);   // the rules are read again at once
  assert.equal(await f.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "S" }), undefined);
});

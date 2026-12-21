// Tests for pi-agent/extensions/training: feedback records (what is kept, what never is), /feedback forget, the
// rules note sent once per session and again after compaction, the train mode's tools offered only in the train mode,
// tools that must ask first, and the tuned profiles the cartridges extension switches to. A fake Pi and a temporary
// home folder (HOME and COS_TRAIN_HOME are set before the extension is loaded).
// Run: node --test tests/training_extension.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "training-ext-"));
process.env.HOME = home;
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
  assert.deepEqual(calls.at(-1), ["--json", "job", "run", "job-2", "--yes"]);
  await logic.runTool(spec("rule_propose"), { text: "-starts with a dash", must: "V\\b" }, { exec, hasUI: false, confirm: async () => false, bin });
  assert.deepEqual(calls.at(-1), ["--json", "rules", "propose", "--must", "V\\b", "--source", "train", "--", "-starts with a dash"]);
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
  let currentNote = noteText;
  const pi: any = {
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
  return { pi, emit, commands, tools, active: () => active, activeSets: () => activeSets, execs, execOpts, setNote: (t: string) => { currentNote = t; } };
}

test("the note goes once per session and again after compaction; train tools only in the train mode; /good records", async () => {
  const f = fakePi("Rules the user asked for. Follow every one in each answer:\n- Use SI units.");
  ext(f.pi);
  assert.ok(f.tools.every((t) => t.defaultActive === false));
  await f.emit("session_start");
  const first = await f.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "S" });
  assert.deepEqual(first, { message: { customType: "training-rules", content: "Rules the user asked for. Follow every one in each answer:\n- Use SI units.", display: false } });
  assert.equal(await f.emit("before_agent_start", { messageType: "user", prompt: "again", systemPrompt: "S" }), undefined);
  await f.emit("session_compact");
  assert.ok(await f.emit("before_agent_start", { messageType: "user", prompt: "after", systemPrompt: "S" }));

  f.pi.events.emit("cos:mode", { mode: "train", packs: [] });
  assert.ok(f.active().includes("rule_test") && f.active().includes("read"));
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
});

test("an updated rule note replaces the earlier one, and retiring the last rule clears it", async () => {
  const f = fakePi("Rules the user asked for. Follow every one in each answer:\n- Use SI units.");
  ext(f.pi);
  await f.emit("session_start");
  const ctx = { hasUI: true, ui: { notify() {}, confirm: async () => true } };
  const first = await f.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "S" });
  assert.equal(first.message.content, "Rules the user asked for. Follow every one in each answer:\n- Use SI units.");

  f.setNote("");
  const activate = f.tools.find((t: any) => t.name === "rule_activate");
  await activate.execute("a1", { id: "rule-1", retire: true }, undefined, undefined, ctx);
  const cleared = await f.emit("before_agent_start", { messageType: "user", prompt: "next", systemPrompt: "S" });
  assert.equal(cleared.message.customType, "training-rules");
  assert.match(cleared.message.content, /No training rules are active now/);
  assert.equal(await f.emit("before_agent_start", { messageType: "user", prompt: "again", systemPrompt: "S" }), undefined);

  f.setNote("Rules the user asked for. Follow every one in each answer:\n- Use metres.");
  await activate.execute("a2", { id: "rule-2" }, undefined, undefined, ctx);
  const updated = await f.emit("before_agent_start", { messageType: "user", prompt: "third", systemPrompt: "S" });
  assert.match(updated.message.content, /replace any earlier training-rules note/);
  assert.match(updated.message.content, /- Use metres\./);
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
    assert.deepEqual(calls[0], ["--json", ...expected], name);
    if (question) assert.match(asked[0]!, question, name); else assert.equal(asked.length, 0, name);
  };
  await run("feedback_summary", {}, ["feedback", "summary"]);
  await run("rule_list", {}, ["rules", "list"]);
  await run("rule_propose", { text: "Use SI units.", must: "\\bV\\b", must_not: "color", prompts: ["q1", "q2"] },
    ["rules", "propose", "--must", "\\bV\\b", "--must-not", "color", "--prompt", "q1", "--prompt", "q2",
      "--source", "train", "--", "Use SI units."]);
  await run("rule_propose", { text: "Be brief." }, ["rules", "propose", "--source", "train", "--", "Be brief."]);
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
  delete process.env.COS_TRAIN_DUMP_PROMPT;
});

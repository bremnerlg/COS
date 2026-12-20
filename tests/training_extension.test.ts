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
  assert.match(await logic.runTool(spec("eval_run"), { id: "job-1" }, { exec, hasUI: false, confirm: async () => true, bin }), /^REFUSED/);
  assert.match(await logic.runTool(spec("deploy"), { id: "job-1", name: "t" }, { exec, hasUI: true, confirm: async () => false, bin }), /^DECLINED/);
  assert.equal(calls.length, 0);
  let asked = "";
  await logic.runTool(spec("job_run"), { id: "job-2" }, { exec, hasUI: true, confirm: async (_t, m) => { asked = m; return true; }, bin });
  assert.match(asked, /model server stops/);
  assert.deepEqual(calls.at(-1), ["--json", "job", "run", "job-2", "--yes"]);
  await logic.runTool(spec("rule_propose"), { text: "-starts with a dash", must: "V\\b" }, { exec, hasUI: false, confirm: async () => false, bin });
  assert.deepEqual(calls.at(-1), ["--json", "rules", "propose", "--must", "V\\b", "--source", "train", "--", "-starts with a dash"]);
  for (const t of ["job_run", "eval_run", "deploy", "rollback", "rule_activate"]) assert.ok(spec(t).ask, `${t} asks`);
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
  const execs: string[][] = [];
  const pi: any = {
    on: (n: string, h: any) => handlers.set(n, [...(handlers.get(n) ?? []), h]),
    events: { on: (n: string, h: any) => bus.set(n, h), emit: (n: string, d: any) => bus.get(n)?.(d) },
    registerCommand: (n: string, c: any) => commands.set(n, c),
    registerTool: (t: any) => tools.push(t),
    getActiveTools: () => active, setActiveTools: (t: string[]) => { active = t; },
    exec: async (_c: string, args: string[]) => { execs.push(args); return { code: 0, stdout: args[1] === "note" ? noteText : '{"id": "rule-1"}', stderr: "" }; },
  };
  const emit = async (n: string, e: any = {}, ctx: any = {}) => { let r; for (const h of handlers.get(n) ?? []) r = (await h(e, ctx)) ?? r; return r; };
  return { pi, emit, commands, tools, active: () => active, execs };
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
    ["bad", "too long", "Explain this.", "It means X [1].", "quick", ["electronics"], true, "/s/2.jsonl"]);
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

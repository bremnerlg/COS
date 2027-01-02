// Tests for pi-agent/extensions/pref: the rules in every run's system prompt and beside each question (re-read when
// rules.jsonl changes), the system prompt written for the over-refusal benchmark, and the /pref command: add, list,
// test, on and off. A fake Pi with a scripted cos-train and a temporary home folder (HOME and COS_TRAIN_HOME are set
// before the extension is loaded).
// Run: node --test tests/pref_extension.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "pref-ext-"));
process.env.HOME = home;
process.env.COS_TRAIN_HOME = join(home, "training");
delete process.env.COS_TRAIN_TRY;
mkdirSync(join(home, ".local/bin"), { recursive: true });
writeFileSync(join(home, ".local/bin/cos-train"), "#!/bin/sh\n");

const logic = await import("../pi-agent/extensions/pref/logic.ts");
const { NOTE_TYPES } = await import("../pi-agent/extensions/notes-first.ts");
const RULES = "Rules the user asked for. Follow every one in each answer:\n- Use SI units.";

type Reply = { code?: number; stdout?: string; stderr?: string };
/** A fake Pi with the events, commands and exec the pref extension uses. cos-train answers with respond(args)
 *  (without its --json --in-cos flags), else the rules note for "rules note" and {"id": "rule-1"} for anything else. */
function fakePi(noteText: string, respond?: (args: string[]) => Reply | undefined) {
  const handlers = new Map<string, any[]>();
  const commands = new Map<string, any>();
  const execs: string[][] = [];
  let currentNote = noteText;
  const pi: any = {
    on: (n: string, h: any) => handlers.set(n, [...(handlers.get(n) ?? []), h]),
    registerCommand: (n: string, c: any) => commands.set(n, c),
    exec: async (_c: string, args: string[], opts: { timeout: number }) => {
      execs.push([...args, `timeout=${opts.timeout}`]);
      const bare = args.filter((a) => a !== "--json" && a !== "--in-cos");
      const r = respond?.(bare);
      if (r) return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      return { code: 0, stdout: bare[1] === "note" ? currentNote : '{"id": "rule-1", "text": "Use SI units."}', stderr: "" };
    },
  };
  const emit = async (n: string, e: any = {}) => { let r; for (const h of handlers.get(n) ?? []) r = (await h(e, {})) ?? r; return r; };
  const pref = (line: string, ctx: any) => commands.get("pref").handler(line, ctx);
  const calls = () => execs.map((a) => a.filter((x) => x !== "--json" && x !== "--in-cos" && !x.startsWith("timeout=")).join(" "));
  return { pi, emit, commands, pref, execs, calls, setNote: (t: string) => { currentNote = t; } };
}

/** A command context whose confirm dialogs answer from the list given, recording what was asked, every notice and
 *  the status line. */
function uiCtx(confirm: boolean[] = []) {
  const notes: string[] = [], asked: string[] = [], status: (string | undefined)[] = [];
  const ctx: any = { hasUI: true, ui: {
    notify: (m: string) => notes.push(m),
    confirm: async (_t: string, m: string) => { asked.push(m); return confirm.shift() ?? false; },
    setStatus: (_k: string, v: string | undefined) => status.push(v),
  } };
  return { ctx, notes, asked, status };
}

/** Mark rules.jsonl as changed (a rule turned on, off or added in any conversation), at a distinct time. */
let rulesTick = 1_000_000;
function touchRules() {
  mkdirSync(logic.TRAIN_HOME, { recursive: true });
  writeFileSync(logic.RULES_FILE, "{}\n");
  rulesTick += 10;
  utimesSync(logic.RULES_FILE, rulesTick, rulesTick);
}

test("/pref alone lists its subcommands, completes them and names an unknown one or a missing rule", async () => {
  const f = fakePi("");
  logic.wire(f.pi);
  const { ctx, notes } = uiCtx();
  await f.pref("", ctx);
  const lines = notes.at(-1)!.split("\n");
  assert.match(lines[0], /^\/pref SUBCOMMAND: the rules COS follows in every answer/);
  assert.deepEqual(lines.slice(1).map((l) => l.trim().split(/\s+/)[0]), ["add", "list", "test", "on", "off"]);
  assert.ok(lines.every((l) => l.length <= 100), "the list fits a terminal");
  assert.deepEqual(logic.completions("o")!.map((c) => c.value), ["on", "off"]);
  assert.equal(logic.completions("on 3"), null);
  await f.pref("teach me", ctx);
  assert.match(notes.at(-1)!, /^There is no \/pref teach\./);
  await f.pref("on units", ctx);
  assert.equal(notes.at(-1), "usage: /pref on RULE (its id from /pref list: rule-3, or 3)");
  assert.equal(logic.ruleIdOf("Rule-12"), "rule-12");
  assert.ok(NOTE_TYPES.has(logic.NOTE_TYPE));                        // older sessions' rules notes are left out
});

test("the rules are in every run's system prompt, read again only when rules.jsonl changes, and beside each question", async () => {
  touchRules();
  const f = fakePi(RULES);
  logic.wire(f.pi);
  await f.emit("session_start");
  const sections = `S\n\n<training_rules>\n${RULES}\n</training_rules>`;
  assert.deepEqual(await f.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "S" }), { systemPrompt: sections });
  assert.deepEqual(await f.emit("before_agent_start", { messageType: "custom", systemPrompt: "S" }), { systemPrompt: sections });
  assert.equal(f.calls().filter((c) => c === "rules note").length, 1);          // read once: rules.jsonl has not changed

  f.setNote("Rules the user asked for. Follow every one in each answer:\n- Use metres.");
  touchRules();                                                                  // turned on in another conversation
  const updated = await f.emit("before_agent_start", { messageType: "user", prompt: "next", systemPrompt: "S" });
  assert.match(updated.systemPrompt, /- Use metres\./);
  assert.doesNotMatch(updated.systemPrompt, /SI units/);

  const messages = [{ role: "user", content: "next" }, { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "and?" }] }];
  const read = await f.emit("context", { messages });
  assert.equal(read.messages[0].content, "next\n\n(Training rules: Use metres.)");
  assert.equal(read.messages[2].content[0].text, "and?\n\n(Training rules: Use metres.)");
  assert.deepEqual(read.messages[1], messages[1]);
  assert.equal(messages[0].content, "next");                                     // the stored message is untouched
  assert.equal(logic.rulesReminder("Rules:\n- Use metres\n- Be brief."), "Training rules: Use metres. Be brief.");

  f.setNote("");
  await f.pref("off 1", uiCtx().ctx);                                            // turning one off reads the note at once
  assert.equal(await f.emit("before_agent_start", { messageType: "user", prompt: "third", systemPrompt: "S" }), undefined);
  assert.equal(await f.emit("context", { messages }), undefined);                // no rules: nothing added
});

test("COS_TRAIN_DUMP_PROMPT writes the system prompt, rules included, for the over-refusal benchmark", async () => {
  const out = join(home, "prompt.txt");
  process.env.COS_TRAIN_DUMP_PROMPT = out;
  try {
    const f = fakePi("");
    logic.wire(f.pi);
    await f.emit("session_start");
    assert.equal(await f.emit("before_agent_start", { messageType: "user", prompt: "Hello.", systemPrompt: "COS SYSTEM PROMPT" }), undefined);
    assert.equal(readFileSync(out, "utf8"), "COS SYSTEM PROMPT");
    touchRules();
    const g = fakePi(RULES);
    logic.wire(g.pi);
    await g.emit("session_start");
    await g.emit("before_agent_start", { messageType: "user", prompt: "Hello.", systemPrompt: "COS SYSTEM PROMPT" });
    assert.match(readFileSync(out, "utf8"), /<training_rules>\n.*Use SI units/s);
  } finally {
    delete process.env.COS_TRAIN_DUMP_PROMPT;
  }
});

test("/pref add saves a rule and uses it at once only when the person says so, and reports failure without pretending", async () => {
  const f = fakePi(RULES);
  logic.wire(f.pi);
  let ui = uiCtx([true]);
  await f.pref("add   ", ui.ctx);
  assert.equal(ui.notes.at(-1), "usage: /pref add TEXT");
  await f.pref("add Give units with every number.", ui.ctx);
  assert.deepEqual(f.calls(), ["rules propose --source pref -- Give units with every number.", "rules activate rule-1 --force", "rules note"]);
  assert.match(ui.asked.at(-1)!, /^Use "Give units with every number\." from now on, untested\? \(No: \/pref test 1 tests it first\.\)$/);
  assert.equal(ui.notes.at(-1), "rule-1 is on from your next question.");

  f.execs.length = 0;
  ui = uiCtx([false]);
  await f.pref("add Keep answers short.", ui.ctx);
  assert.equal(ui.notes.at(-1), "rule-1 saved, off: /pref test 1 tests it, /pref on 1 uses it.");
  assert.ok(!f.calls().some((c) => c.includes("activate")));

  const g = fakePi("", (a) => a[1] === "propose" ? { code: 1, stdout: '{"error": "bad regex"}' } : undefined);
  logic.wire(g.pi);
  ui = uiCtx([true]);
  await g.pref("add Broken.", ui.ctx);
  assert.equal(ui.notes.at(-1), "The rule was not saved: bad regex");
  const h = fakePi("", (a) => a[1] === "activate" ? { code: 1, stderr: "cannot activate" } : undefined);
  logic.wire(h.pi);
  ui = uiCtx([true]);
  await h.pref("add Needs activation.", ui.ctx);
  assert.equal(ui.notes.at(-1), "The rule was not turned on: cannot activate");
});

test("/pref test shows the test, offers to turn on a rule that passed, and asks nothing after a failure", async () => {
  let passed = true;
  const f = fakePi(RULES, (a) => a[1] === "test"
    ? { code: passed ? 0 : 1, stdout: `PASS  q  (judged)\n${a[2]}: ${passed ? "PASSED" : "FAILED"} (score 1.0)` } : undefined);
  logic.wire(f.pi);
  let ui = uiCtx([true]);
  await f.pref("test 3", ui.ctx);
  assert.ok(f.execs[0].includes(`timeout=${logic.TEST_MS}`));                 // its prompts, small talk and the quick eval
  assert.deepEqual(f.calls().slice(0, 2), ["rules test rule-3", "rules activate rule-3"]);
  assert.deepEqual(ui.status, ["pref: testing rule-3", undefined]);
  assert.ok(ui.notes.includes("PASS  q  (judged)\nrule-3: PASSED (score 1.0)"));
  assert.equal(ui.asked.at(-1), "rule-3 passed. Use it from now on?");
  assert.equal(ui.notes.at(-1), "rule-3 is on from your next question: Use SI units.");

  passed = false;
  f.execs.length = 0;
  ui = uiCtx([true]);
  await f.pref("test rule-3", ui.ctx);
  assert.equal(ui.notes.at(-1), "PASS  q  (judged)\nrule-3: FAILED (score 1.0)");
  assert.deepEqual(ui.asked, []);
  assert.deepEqual(f.calls(), ["rules test rule-3"]);
});

test("/pref on asks before it uses an untested rule, and /pref off and list run cos-train", async () => {
  const untested = (a: string[]) => a[1] === "activate" && !a.includes("--force")
    ? { code: 1, stdout: '{"error": "rule-2 has not passed a test yet: /pref test rule-2"}' } : undefined;
  let f = fakePi(RULES, untested);
  logic.wire(f.pi);
  let ui = uiCtx([false]);
  await f.pref("on 2", ui.ctx);
  assert.equal(ui.asked.at(-1), "rule-2 has not passed a test (/pref test 2). Use it untested?");
  assert.equal(ui.notes.at(-1), "rule-2 stays off.");
  assert.deepEqual(f.calls(), ["rules activate rule-2"]);
  ui = uiCtx([true]);
  await f.pref("on rule-2", ui.ctx);
  assert.ok(f.calls().includes("rules activate rule-2 --force"));
  assert.equal(ui.notes.at(-1), "rule-2 is on from your next question: Use SI units.");

  f = fakePi("", (a) => a[1] === "retire" ? { stdout: '{"id": "rule-2", "status": "retired"}' }
    : a[1] === "list" ? { stdout: "rule-1   active   untested     Use SI units." } : undefined);
  logic.wire(f.pi);
  ui = uiCtx();
  await f.pref("off 2", ui.ctx);
  assert.equal(ui.notes.at(-1), "rule-2 is off from your next question.");
  await f.pref("list", ui.ctx);
  assert.deepEqual(f.execs.at(-1)!.slice(0, 3), ["--in-cos", "rules", "list"]);
  assert.equal(ui.notes.at(-1), "rule-1   active   untested     Use SI units.");
  const g = fakePi("", (a) => a[1] === "retire" ? { code: 1, stdout: '{"error": "no rule rule-9"}' } : undefined);
  logic.wire(g.pi);
  await g.pref("off 9", ui.ctx);
  assert.equal(ui.notes.at(-1), "rule-9 was not turned off: no rule rule-9");
});

test("the Rules page: Add a rule first, then each rule with on or off and tested; Enter turns it the other way", async () => {
  const toggled: Array<[string, boolean]> = [];
  let added = 0;
  const page = logic.rulesPage(async () => [
    { id: "rule-1", status: "active", text: "Give units.", tested: { passed: true } },
    { id: "rule-2", status: "retired", text: "Cite sources.", tested: null }],
  async (id: string, on: boolean) => { toggled.push([id, on]); }, async () => { added++; });
  assert.equal(page.remoteMin, 0);
  const rows = await page.remote!("", new AbortController().signal);
  assert.deepEqual(rows.map((r: any) => [r.label, r.value ?? ""]), [["Add a rule…", ""], ["Give units.", "on · tested"], ["Cite sources.", "off · untested"]]);
  assert.match(rows[1].help!, /Enter: turn it off · \/pref test 1/);
  await rows[1].run!(); await rows[2].run!(); await rows[0].run!();
  assert.deepEqual(toggled, [["rule-1", false], ["rule-2", true]]);
  assert.equal(added, 1);
  assert.deepEqual((await page.remote!("cite", new AbortController().signal)).map((r: any) => r.label), ["Add a rule…", "Cite sources."]);
});
